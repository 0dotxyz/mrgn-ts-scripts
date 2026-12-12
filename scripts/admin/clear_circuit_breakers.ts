import {
  AddressLookupTableAccount,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { BN, Idl, Program } from "@coral-xyz/anchor";
import { bs58 } from "@coral-xyz/anchor/dist/cjs/utils/bytes";
import { wrappedI80F48toBigNumber } from "@mrgnlabs/mrgn-common";
import BigNumber from "bignumber.js";
import { commonSetup } from "../../lib/common-setup";
import { packInstructions } from "./configure_circuit_breaker";
import marginfiIdl from "../../idl/marginfi.json";

/**
 * Scan every bank in the group for circuit-breaker state and clear it with
 * `lending_pool_clear_circuit_breaker` (admin or risk_admin).
 *
 * Targets:
 *   - broken: operational state `CircuitBroken` (non-expiring; only this ix restores the
 *     pre-break state held in `cb_pre_break_state`);
 *   - halted: breaker enabled, tier > 0, `now < cb_halt_ended_at`.
 * Also reported, cleared only with --include-expired: tier > 0 whose halt already ended. Such a
 * bank is not halted, but the next trip escalates from that tier.
 *
 * Usage:
 *   npx ts-node --transpile-only scripts/admin/clear_circuit_breakers.ts [--check]
 *     [--only ADDRESS]... [--include-expired] [--no-reseed] [--max-bytes N] [--max-banks N]
 *
 * --check            report only, build nothing.
 * --no-reseed        keep the EMA / window reference prices. By default they are zeroed so the
 *                    next pulse reseeds from the live oracle; without that a bank whose price
 *                    genuinely moved re-halts on the next pulse. Keep the reference only if
 *                    the move that tripped the breaker is believed to be bad data.
 *
 * SEND = false prints base58 v0 txs for Squads, signed by the group admin (the multisig).
 * SEND = true signs with WALLET_PATH, which must be the group's admin or risk_admin.
 */
const SEND = false;

const PROGRAM_ID = "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA";
const GROUP = new PublicKey("4qp6Fx6tnZkY5Wropq9wUYgtFxXKwE6viZxFHg3rdAG8");
const LUTS = [
  new PublicKey("CQ8omkUwDtsszuJLo9grtXCeEyDU4QqBLRv9AjRDaUZ3"),
  new PublicKey("2b8UjpA3bAe7f8gcXd1gA3rFe6WuGZiKRNUXsS6tghEk"),
];
const WALLET_PATH = "/.config/deleverager/id.json";
/** Same Squads import ceiling as configure_circuit_breaker.ts. */
const KNOWN_GOOD_TX_BYTES = 458;
const MAX_BANKS_PER_TX = 8;

const CIRCUIT_BREAKER_ENABLED_BIT = 11;
const GROUP_OFFSET = 41; // discriminator 8 + mint 32 + mint_decimals 1
const STATE_NAMES = [
  "paused",
  "operational",
  "reduceOnly",
  "killedByBankruptcy",
  "reduceOnlyWithBorrowingPower",
  "circuitBroken",
];

type Kind = "broken" | "halted" | "expired";
type Row = {
  bank: PublicKey;
  symbol: string;
  kind: Kind;
  state: string;
  preBreak: string;
  tier: number;
  trips: number;
  haltEndsIn: number;
  priceDevPct: string;
};

function argValues(name: string): string[] {
  return process.argv.flatMap((a, i) => (a === name && process.argv[i + 1] ? [process.argv[i + 1]] : []));
}
function argNum(name: string, fallback: number): number {
  const v = argValues(name)[0];
  return v ? Number(v) : fallback;
}

/** Bank symbols from the local dumps (banks.json, then bank_metadata_dump.json names). */
function loadSymbols(): Map<string, string> {
  const map = new Map<string, string>();
  const load = (file: string, addrKey: string, symKey: string) => {
    try {
      for (const m of require(file) as any[]) {
        if (m[addrKey] && m[symKey] && !map.has(m[addrKey])) map.set(m[addrKey], m[symKey]);
      }
    } catch {}
  };
  load("../../banks.json", "address", "tokenSymbol");
  load("../../bank_metadata_dump.json", "bankAddress", "bankName");
  return map;
}

async function main() {
  const checkOnly = process.argv.includes("--check");
  const includeExpired = process.argv.includes("--include-expired");
  const reseed = !process.argv.includes("--no-reseed");
  const only = argValues("--only");
  const maxBytes = argNum("--max-bytes", KNOWN_GOOD_TX_BYTES);
  const maxBanks = argNum("--max-banks", MAX_BANKS_PER_TX);

  // The authority is decided after reading the group; the provider only needs a payer key.
  const user = commonSetup(SEND, PROGRAM_ID, WALLET_PATH, new PublicKey("CYXEgwbPHu2f9cY3mcUkinzDoDcsSan7myh1uBvYRbEw"));
  const connection = user.connection;
  const program = new Program(marginfiIdl as Idl, user.provider);
  const accounts = program.account as any;

  const group = await accounts.marginfiGroup.fetch(GROUP);
  const admin: PublicKey = group.admin;
  const riskAdmin: PublicKey = group.riskAdmin;
  console.log(`group admin ${admin.toBase58()}, risk admin ${riskAdmin.toBase58()}`);

  let authority = admin;
  if (SEND) {
    const signer = user.wallet.publicKey;
    if (!signer.equals(admin) && !signer.equals(riskAdmin)) {
      throw new Error(`${signer.toBase58()} is neither the admin nor the risk admin`);
    }
    authority = signer;
  }

  const banks: { publicKey: PublicKey; account: any }[] = await accounts.bank.all([
    { memcmp: { offset: GROUP_OFFSET, bytes: GROUP.toBase58() } },
  ]);
  const symbols = loadSymbols();
  const now = Math.floor(Date.now() / 1000);

  let enabled = 0;
  const rows: Row[] = [];
  for (const { publicKey, account: b } of banks) {
    const flagOn = new BN(b.flags).testn(CIRCUIT_BREAKER_ENABLED_BIT);
    if (flagOn) enabled++;
    const state = Object.keys(b.config.operationalState)[0];
    const tier: number = b.cbTier;
    const endedAt = Number(b.cbHaltEndedAt);

    let kind: Kind | null = null;
    if (state === "circuitBroken") kind = "broken";
    else if (flagOn && tier > 0 && now < endedAt) kind = "halted";
    else if (tier > 0) kind = "expired";
    if (!kind) continue;

    let mult = wrappedI80F48toBigNumber(b.cache.priceMultiplier);
    if (mult.isZero()) mult = new BigNumber(1);
    const live = wrappedI80F48toBigNumber(b.cache.lastOraclePrice).times(mult);
    const ref = wrappedI80F48toBigNumber(b.cbReferencePrice);
    const dev = ref.isZero() ? "n/a" : live.div(ref).minus(1).times(100).toFixed(2) + "%";

    rows.push({
      bank: publicKey,
      symbol: symbols.get(publicKey.toBase58()) ?? "?",
      kind,
      state,
      preBreak: kind === "broken" ? STATE_NAMES[b.cbPreBreakState] ?? String(b.cbPreBreakState) : "",
      tier,
      trips: b.cbTier3ConsecutiveTrips,
      haltEndsIn: endedAt - now,
      priceDevPct: dev,
    });
  }

  console.log(`${banks.length} banks in group, breaker enabled on ${enabled}`);
  const order: Record<Kind, number> = { broken: 0, halted: 1, expired: 2 };
  rows.sort((a, b) => order[a.kind] - order[b.kind] || a.symbol.localeCompare(b.symbol));
  for (const r of rows) {
    const extra =
      r.kind === "broken"
        ? `restores ${r.preBreak}`
        : r.kind === "halted"
          ? `halt ends in ${r.haltEndsIn}s`
          : `halt ended ${-r.haltEndsIn}s ago`;
    console.log(
      `[${r.kind.padEnd(7)}] ${r.symbol.padEnd(10)} ${r.bank.toBase58()}  tier ${r.tier} trips ${r.trips}  ` +
        `price vs reference ${r.priceDevPct}  ${extra}`,
    );
  }
  if (rows.length === 0) console.log("no circuit-breaker state found");

  const targets = rows.filter(
    (r) =>
      (r.kind !== "expired" || includeExpired) && (only.length === 0 || only.includes(r.bank.toBase58())),
  );
  console.log(`\n${targets.length} bank(s) to clear (reseed_reference = ${reseed})`);
  if (checkOnly || targets.length === 0) return;

  const ixs: TransactionInstruction[] = [];
  for (const r of targets) {
    ixs.push(
      await (program.methods as any)
        .lendingPoolClearCircuitBreaker(reseed)
        .accountsPartial({ group: GROUP, authority, bank: r.bank })
        .instruction(),
    );
  }

  const luts: AddressLookupTableAccount[] = [];
  for (const key of LUTS) {
    const lookup = await connection.getAddressLookupTable(key);
    if (lookup.value) luts.push(lookup.value);
  }

  const batches = packInstructions(ixs, authority, luts, maxBytes, maxBanks);
  let cursor = 0;
  for (const [i, batch] of batches.entries()) {
    const members = targets.slice(cursor, cursor + batch.length);
    cursor += batch.length;
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    const tx = new VersionedTransaction(
      new TransactionMessage({ payerKey: authority, recentBlockhash: blockhash, instructions: batch }).compileToV0Message(
        luts,
      ),
    );
    console.log(
      `\ntx ${i + 1}/${batches.length}: ${batch.length} banks, ${tx.serialize().length} bytes: ${members
        .map((m) => m.symbol)
        .join(", ")}`,
    );

    const sim = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
    console.log(`simulate: ${sim.value.err ? "FAIL " + JSON.stringify(sim.value.err) : "ok"} (${sim.value.unitsConsumed} CU)`);
    if (sim.value.err) {
      (sim.value.logs ?? []).slice(-8).forEach((l) => console.log("  " + l));
      continue;
    }

    if (SEND) {
      tx.sign([(user.wallet as any).payer]);
      const signature = await connection.sendTransaction(tx, { maxRetries: 2 });
      await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
      console.log("tx signature:", signature);
    } else {
      console.log("Base58-encoded transaction:", bs58.encode(tx.serialize()));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
