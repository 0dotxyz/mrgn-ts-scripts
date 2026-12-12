/**
 * Deposit tokens into a bank via `lending_pool_emissions_deposit` (permissionless).
 *
 * The tokens go straight into the liquidity vault and the bank's `asset_share_value` rises by
 * amount / total_asset_shares. Every current depositor gains pro rata, so this is the inverse of
 * the socialized-loss step in `handle_bankruptcy`.
 *
 * SEND = false simulates only. AMOUNT_UI = null deposits the wallet's whole balance of the mint.
 *
 * Run: npx ts-node scripts/risk/emissions_deposit.ts
 */
import {
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync, wrappedI80F48toBigNumber } from "@mrgnlabs/mrgn-common";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BigNumber from "bignumber.js";
import { commonSetup } from "../../lib/common-setup";

const SEND = true;

const config = {
  PROGRAM_ID: "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA",
  /** LST bank (mint LSTxxxnJzKDFSLr4dUkPcmCf5VyryEqzPLz5j4bpxFp). */
  BANK: new PublicKey("DMoqjmsuoru986HgfjqrKEvPv8YBufvBGADHUonkadC5"),
  /** KiVSJuZ2kt1X1bpheKTocJM4MWRx6Ua2mS4tesXAMyH. Signs and funds the deposit. */
  WALLET: "/.config/deleverager/id.json",
  /** Whole tokens to deposit, or null for the wallet's entire balance of the bank mint. */
  AMOUNT_UI: 105.759419 as number | null,
  /** Reference for the printout: total LST socialized on 2026-11-26 (215 legs, from logs/bankruptcy_send_*.csv). */
  SOCIALIZED_UI: 105.759419,
  PRIORITY_MICRO_LAMPORTS: 50_000,
};

// Mirrors constants.rs.
const MIN_EMISSIONS_SHARE_SUPPLY = new BigNumber(2 ** 20);
const MAX_EMISSIONS_ASSET_SHARE_VALUE = new BigNumber(1000);

async function main() {
  const user = commonSetup(true, config.PROGRAM_ID, config.WALLET, undefined);
  const program = user.program;
  const conn = program.provider.connection;
  const payer = user.wallet.publicKey;

  const bank: any = await (program.account as any).bank.fetch(config.BANK);
  const mintInfo = await conn.getAccountInfo(bank.mint);
  if (!mintInfo) throw new Error("mint not found");
  const tokenProgram = mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const decimals: number = bank.mintDecimals;
  const scale = new BigNumber(10).pow(decimals);

  const state = Object.keys(bank.config.operationalState)[0];
  const assetTag: number = bank.config.assetTag;
  const asv = wrappedI80F48toBigNumber(bank.assetShareValue);
  const totalShares = wrappedI80F48toBigNumber(bank.totalAssetShares);
  const totalAssets = totalShares.times(asv);

  const ata = getAssociatedTokenAddressSync(bank.mint, payer, true, tokenProgram);
  const bal = await conn.getTokenAccountBalance(ata).catch(() => null);
  const walletNative = new BigNumber(bal?.value.amount ?? 0);

  const amountNative =
    config.AMOUNT_UI === null
      ? walletNative
      : new BigNumber(config.AMOUNT_UI).times(scale).integerValue(BigNumber.ROUND_FLOOR);

  // Ignores interest accrued at execution; that only moves the figures by a hair.
  const newAsv = totalAssets.plus(amountNative).div(totalShares);

  console.log(`wallet          ${payer.toBase58()}`);
  console.log(`bank            ${config.BANK.toBase58()}  mint ${bank.mint.toBase58()} (${tokenProgram.equals(TOKEN_PROGRAM_ID) ? "spl" : "t22"}, ${decimals} dp)`);
  console.log(`state/assetTag  ${state} / ${assetTag}`);
  console.log(`funding ATA     ${ata.toBase58()}  balance ${walletNative.div(scale).toFixed()}`);
  console.log(`deposit         ${amountNative.div(scale).toFixed()} (${amountNative.toFixed()} native)`);
  console.log(`bank deposits   ${totalAssets.div(scale).toFixed(4)} tokens over ${totalShares.div(scale).toFixed(4)} shares`);
  console.log(`asset share val ${asv.toFixed(12)} -> ${newAsv.toFixed(12)}  (+${newAsv.div(asv).minus(1).times(100).toFixed(4)}%)`);
  if (config.SOCIALIZED_UI) {
    const diff = amountNative.div(scale).minus(config.SOCIALIZED_UI);
    console.log(`vs socialized   ${config.SOCIALIZED_UI}  (${diff.gte(0) ? "+" : ""}${diff.toFixed(4)})`);
  }

  const problems: string[] = [];
  if (amountNative.lte(0)) problems.push("amount is zero");
  if (amountNative.gt(walletNative)) problems.push("amount exceeds wallet balance");
  if (state !== "operational") problems.push(`bank is ${state}; the ix fails if paused or reduce-only`);
  if (assetTag !== 0 && assetTag !== 1) problems.push(`asset tag ${assetTag} is not a standard marginfi bank`);
  if (totalShares.lt(MIN_EMISSIONS_SHARE_SUPPLY)) problems.push("share supply below MIN_EMISSIONS_SHARE_SUPPLY");
  if (newAsv.gte(MAX_EMISSIONS_ASSET_SHARE_VALUE)) problems.push("new share value would hit MAX_EMISSIONS_ASSET_SHARE_VALUE");
  if (problems.length) {
    problems.forEach((p) => console.log(`ERROR ${p}`));
    process.exit(1);
  }

  const ix = await (program.methods as any)
    .lendingPoolEmissionsDeposit(new BN(amountNative.toFixed(0)))
    .accounts({
      bank: config.BANK,
      emissionsFundingAccount: ata,
      depositor: payer,
      liquidityVault: bank.liquidityVault,
      tokenProgram,
    } as any)
    .instruction();

  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.PRIORITY_MICRO_LAMPORTS }),
    ix,
  );
  tx.feePayer = payer;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;

  const sim = await conn.simulateTransaction(tx);
  console.log(`simulate        ${sim.value.err ? "FAIL " + JSON.stringify(sim.value.err) : "ok"}  (${sim.value.unitsConsumed} CU)`);
  (sim.value.logs ?? []).filter((l) => /Program log|Error|failed/.test(l)).forEach((l) => console.log("  " + l));
  if (sim.value.err) process.exit(1);

  if (!SEND) {
    console.log("dry run: set SEND = true to execute");
    return;
  }
  const sig = await sendAndConfirmTransaction(conn, tx, [(user.wallet as any).payer], { commitment: "confirmed" });
  console.log(`sent            ${sig}`);

  const after: any = await (program.account as any).bank.fetch(config.BANK);
  console.log(`asset share val now ${wrappedI80F48toBigNumber(after.assetShareValue).toFixed(12)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
