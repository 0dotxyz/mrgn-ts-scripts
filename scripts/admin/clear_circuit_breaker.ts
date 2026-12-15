import {
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { bs58 } from "@coral-xyz/anchor/dist/cjs/utils/bytes";
import { wrappedI80F48toBigNumber } from "@mrgnlabs/mrgn-common";
import { commonSetup } from "../../lib/common-setup";
import marginfiIdl from "../../idl/marginfi.json";

const PROGRAM_ID = "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA";
const GROUP = new PublicKey("4qp6Fx6tnZkY5Wropq9wUYgtFxXKwE6viZxFHg3rdAG8");
const ADMIN = new PublicKey("CYXEgwbPHu2f9cY3mcUkinzDoDcsSan7myh1uBvYRbEw");

const USAGE = `Clear a circuit-breaker halt (any tier, including CircuitBroken) on one or more banks.

Usage: pnpm banks:clear-circuit-breaker BANK... [--reseed]

Builds one lending_pool_clear_circuit_breaker ix per bank, signed by the group admin (Squads),
simulates it and prints the unsigned base58 v0 tx. A CircuitBroken bank goes back to the
operational state it held before the break (cb_pre_break_state).

  --reseed  Also zero the EMA and window references so the next pulse reseeds them from live
            oracle data. Use when the new price level is valid; without it the old reference
            usually re-halts the bank on the next pulse.`;

type OnChainBank = {
  group: PublicKey;
  config: {
    operationalState: Record<string, unknown>;
    cbDeviationBpsTiers: number[];
  };
  cbTier: number;
  cbTier3ConsecutiveTrips: number;
  cbPreBreakState: number;
  cbHaltStartedAt: BN;
  cbHaltEndedAt: BN;
  cbReferencePrice: { value: number[] };
  cbWindowReferencePrice: { value: number[] };
  cache: {
    lastOraclePrice: { value: number[] };
    lastOraclePriceTimestamp: BN;
  };
};

const iso = (ts: BN) =>
  ts.isZero() ? "-" : new Date(ts.toNumber() * 1000).toISOString();

function describe(bank: OnChainBank) {
  return {
    operationalState: Object.keys(bank.config.operationalState)[0],
    cbTier: bank.cbTier,
    cbTier3ConsecutiveTrips: bank.cbTier3ConsecutiveTrips,
    cbPreBreakState: bank.cbPreBreakState,
    cbHaltStartedAt: iso(bank.cbHaltStartedAt),
    cbHaltEndedAt: iso(bank.cbHaltEndedAt),
    cbReferencePrice: wrappedI80F48toBigNumber(bank.cbReferencePrice).toFixed(6),
    cbWindowReferencePrice: wrappedI80F48toBigNumber(
      bank.cbWindowReferencePrice,
    ).toFixed(6),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const reseed = argv.includes("--reseed");
  const banks = argv
    .filter((a) => !a.startsWith("--"))
    .map((a) => new PublicKey(a));
  if (banks.length === 0) {
    console.log(USAGE);
    process.exit(1);
  }

  const user = commonSetup(false, PROGRAM_ID, undefined, ADMIN);
  const connection = user.connection;
  // Typed as the generic Idl: the full Marginfi type is too deep for ts-node to instantiate.
  const program = new Program(marginfiIdl as Idl, user.provider);
  const fetchBank = (key: PublicKey) =>
    program.account["bank"].fetch(key) as unknown as Promise<OnChainBank>;
  const decodeBank = (data: Buffer) =>
    program.coder.accounts.decode("bank", data) as OnChainBank;

  const now = Math.floor(Date.now() / 1000);
  const instructions = [];
  for (const key of banks) {
    const bank = await fetchBank(key);
    if (!bank.group.equals(GROUP)) {
      throw new Error(`${key.toBase58()} is in group ${bank.group.toBase58()}`);
    }
    console.log(`\n${key.toBase58()} before:`, describe(bank));

    const ref = wrappedI80F48toBigNumber(bank.cbReferencePrice);
    const cached = wrappedI80F48toBigNumber(bank.cache.lastOraclePrice);
    if (ref.gt(0) && cached.gt(0)) {
      const devBps = cached.div(ref).minus(1).abs().times(10_000).toNumber();
      const tier1 = bank.config.cbDeviationBpsTiers[0];
      console.log(
        `  cached price ${cached.toFixed(6)} (${now - bank.cache.lastOraclePriceTimestamp.toNumber()}s old) ` +
          `is ${devBps.toFixed(0)} bps from the reference; tier 1 is ${tier1} bps`,
      );
      if (devBps >= tier1 && !reseed) {
        console.warn(
          "  WARNING: without --reseed the next pulse will likely re-halt this bank",
        );
      }
    }

    instructions.push(
      await program.methods["lendingPoolClearCircuitBreaker"](reseed)
        .accountsPartial({ group: GROUP, authority: ADMIN, bank: key })
        .instruction(),
    );
  }

  const { blockhash } = await connection.getLatestBlockhash();
  const tx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: ADMIN,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message(),
  );

  const sim = await connection.simulateTransaction(tx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    accounts: {
      encoding: "base64",
      addresses: banks.map((b) => b.toBase58()),
    },
  });
  if (sim.value.err) {
    console.error("simulation failed:", sim.value.err, sim.value.logs);
    process.exit(1);
  }
  sim.value.accounts?.forEach((acc, i) => {
    if (acc) {
      const after = decodeBank(Buffer.from(acc.data[0], "base64"));
      console.log(`\n${banks[i].toBase58()} after (simulated):`, describe(after));
    }
  });
  console.log(`\nsimulation ok, ${sim.value.unitsConsumed} CU, reseed=${reseed}`);

  console.log(`\n${tx.serialize().length} bytes`);
  console.log("Base58-encoded transaction:", bs58.encode(tx.serialize()));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
