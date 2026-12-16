/**
 * Settle bad debt: run `lending_pool_handle_bankruptcy` on every bankrupt account in the group.
 *
 * For each account (equity assets < liabilities), every liability balance is written off: first
 * from the liability bank's insurance vault, the rest socialized across that bank's depositors
 * (asset share value drops). The account is flagged DISABLED / has_been_bankrupted.
 *
 * Signer must be the group's risk admin (set by the governance admin, via
 * scripts/admin/configure_group.ts). Dry run (SEND = false) simulates every tx and writes the
 * plan + per-bank impact; SEND = true settles and writes a CSV log. Txs are v1 (lib/tx-v1.ts).
 *
 * An account must be bankrupt on-chain: < $0.10 of collateral and liabs > assets. See the config
 * for isolated collateral, bank-killing and seizing (SEIZE_FIRST).
 *
 * Re-runnable: state is re-read from chain every run, settled balances simply drop out.
 */
import fs from "fs";
import path from "path";
import BigNumber from "bignumber.js";
import { AccountMeta, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { wrappedI80F48toBigNumber } from "@mrgnlabs/mrgn-common";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { commonSetup, registerKaminoProgram } from "../../lib/common-setup";
import { simpleRefreshReserve } from "../kamino/ixes-common";
import { KLEND_PROGRAM_ID } from "../kamino/kamino-types";
import { compileV1, sendV1, signV1, simulateV1, V1_MAX_COMPUTE_UNITS, V1_MAX_LOADED_DATA } from "../../lib/tx-v1";
import {
  bankPrice,
  deleverage,
  deriveStakedOnramp,
  InsufficientRepayFunds,
  JUPLEND_SETUPS,
  KAMINO_SETUPS,
  ORACLE_KEY_INDICES,
} from "./deleverage";

/** false = dry run: build + simulate everything, send nothing. */
const SEND = false;

const config = {
  PROGRAM_ID: "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA",
  GROUP: new PublicKey("4qp6Fx6tnZkY5Wropq9wUYgtFxXKwE6viZxFHg3rdAG8"),
  /** Pays fees; must be the risk admin when SEND. */
  WALLET: "/.config/deleverager/id.json",

  /** Candidate list. Every candidate is re-checked on-chain, the API only narrows the scan. */
  SOURCE_URL: "https://api.0.xyz/v0/solvency?minUsd=0",
  /** Optional override: one account pubkey per line (first tab column). Ignores MIN_SHORTFALL_USD. */
  ACCOUNTS_FILE: "",
  /** Only settle accounts whose API shortfall is at least this (USD). 0 = everything. */
  MIN_SHORTFALL_USD: 0,

  /** Liability banks that may be killed by socialization (empty = never kill a bank). */
  ALLOW_KILL_BANKS: [] as string[],
  /** Liability banks to leave alone entirely. */
  SKIP_BANKS: [] as string[],

  /**
   * Accounts still holding >= $0.10 of collateral: seize it first via deleverage.ts (collateral
   * mode, risk admin), then bankrupt the rest. The wallet must hold the debt tokens it repays with
   * (stables first, then the odd ones; SOL must be wrapped). false = skip and list them.
   */
  SEIZE_FIRST: true,
  /**
   * Isolated-tier collateral counts as $0 in the on-chain bankruptcy check, so bankrupting wipes
   * it. Accounts holding at least this much (USD, per account) are set aside into
   * logs/bankruptcy_isolated_*.tsv instead.
   */
  ISOLATED_MAX_USD: 1,
  /**
   * A leg is settled only while the account's remaining debt exceeds its (non-isolated)
   * collateral times this, at cached prices. Above 1 skips borderline legs that live prices could
   * make solvent; 1 tries them all (every tx is simulated first, so a miss costs nothing).
   */
  BANKRUPT_MARGIN: 1.0,
  /** Wrap SOL from the wallet when a seizure must repay SOL debt and wSOL is short (SEND only). */
  AUTO_WRAP_SOL: true,
  /** Collateral positions below this (USD) are left in place; the $0.10 limit is on the total. */
  SEIZE_MIN_USD: 0.001,
  /** LUT for the seizing deleverage txs; must be owned by WALLET (extended on demand). */
  DELEVERAGE_LUT: new PublicKey("3S5KoqRRSEhWSsmfszFnKHaEAE9Yxt5dEMNHm65xqpX8"),

  /** Upper bound per tx; the hard limits are v1's 64 keys / 4096 bytes / 1.4M CU. */
  MAX_ACCOUNTS_PER_TX: 8,
  /** v1 priority fee: flat lamports per tx (on top of 5000 per signature). */
  PRIORITY_FEE_LAMPORTS: 10_000,
  /** Pause between RPC-heavy steps (simulate/send), ms. */
  PACE_MS: 400,
  LOG_DIR: "logs",
};

const BANKRUPT_THRESHOLD_USD = 0.1;
const CHUNK = 100;

type Leg = {
  bank: PublicKey;
  shares: BigNumber;
  native: BigNumber;
  /** At price + conf, as the on-chain check sees it. */
  usd: BigNumber;
  /** At mid price, for reporting. */
  usdMid: BigNumber;
  covered: BigNumber;
  socialized: BigNumber;
};

type Plan = {
  account: PublicKey;
  apiShortfall: number;
  assetUsd: BigNumber;
  legs: Leg[];
  /** [bank, ...oracles] for every active balance, in balance order. */
  remaining: AccountMeta[];
  kaminoReserves: PublicKey[];
};

type Outcome = {
  status: "settled" | "simulated" | "failed" | "skipped";
  plan: Plan;
  signature?: string;
  error?: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chunks = <T>(xs: T[], n: number) =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const ro = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });

async function main() {
  const user = commonSetup(true, config.PROGRAM_ID, config.WALLET, undefined);
  registerKaminoProgram(user, KLEND_PROGRAM_ID.toString());
  const program = user.program;
  const connection = user.connection;
  const wallet = user.wallet.publicKey;
  const idlErrors = new Map<number, string>(
    ((program.idl as any).errors ?? []).map((e: any) => [e.code, e.name]),
  );

  const group = await program.account.marginfiGroup.fetch(config.GROUP);
  // handle_bankruptcy also accepts the admin, but SEIZE_FIRST's start_deleverage needs the risk admin.
  const isRiskAdmin =
    wallet.equals(group.riskAdmin) || (!config.SEIZE_FIRST && wallet.equals(group.admin));
  if (SEND && !isRiskAdmin) {
    throw new Error(
      `wallet ${wallet.toBase58()} is not the group risk admin (${group.riskAdmin.toBase58()}). ` +
        `Switch RISK_ADMIN via scripts/admin/configure_group.ts first.`,
    );
  }
  // Dry run before the switch: simulate as the current risk admin (sigVerify is off).
  const signer: PublicKey = isRiskAdmin ? wallet : group.riskAdmin;
  console.log(`mode: ${SEND ? "SEND" : "DRY RUN"}   payer: ${wallet.toBase58()}   signer: ${signer.toBase58()}`);

  // ---- 1. candidates --------------------------------------------------------------------------
  const symbols = new Map<string, string>();
  let candidates: { address: string; shortfall: number }[];
  if (config.ACCOUNTS_FILE) {
    candidates = fs
      .readFileSync(config.ACCOUNTS_FILE, "utf8")
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith("#"))
      .map((l) => ({ address: l.split("\t")[0].trim(), shortfall: Infinity }));
  } else {
    const res = await fetch(config.SOURCE_URL);
    if (!res.ok) throw new Error(`solvency API ${res.status}`);
    const body: any = await res.json();
    candidates = body.badDebtAccounts.map((r: any) => {
      for (const p of r.positions) symbols.set(p.bank, p.symbol);
      return { address: r.address, shortfall: -Number(r.health.equity) };
    });
    console.log(`API: ${candidates.length} bad-debt accounts, net bad debt $${Number(body.summary.netBadDebt).toFixed(2)}`);
  }
  candidates = candidates
    .filter((c) => c.shortfall >= config.MIN_SHORTFALL_USD)
    .sort((a, b) => b.shortfall - a.shortfall);
  console.log(`candidates after MIN_SHORTFALL_USD=${config.MIN_SHORTFALL_USD}: ${candidates.length}`);

  // ---- 2. on-chain state ----------------------------------------------------------------------
  const accounts = new Map<string, any>();
  for (const c of chunks(candidates, CHUNK)) {
    const fetched = await program.account.marginfiAccount.fetchMultiple(c.map((x) => new PublicKey(x.address)));
    c.forEach((x, i) => fetched[i] && accounts.set(x.address, fetched[i]));
    await sleep(config.PACE_MS);
  }
  console.log(`fetched ${accounts.size} accounts`);

  const bankKeys = new Set<string>();
  for (const a of accounts.values())
    for (const b of a.lendingAccount.balances) if (b.active) bankKeys.add(b.bankPk.toBase58());
  const banks = new Map<string, any>();
  for (const c of chunks([...bankKeys], CHUNK)) {
    const fetched = await program.account.bank.fetchMultiple(c.map((k) => new PublicKey(k)));
    c.forEach((k, i) => fetched[i] && banks.set(k, fetched[i]));
  }
  console.log(`fetched ${banks.size} banks`);

  // Token program per bank (T22 needs the mint first in remaining accounts) and insurance balances.
  const tokenPrograms = new Map<string, PublicKey>();
  const insurance = new Map<string, BigNumber>();
  {
    const keys = [...banks.keys()];
    for (const c of chunks(keys, CHUNK)) {
      const mints = await connection.getMultipleAccountsInfo(c.map((k) => banks.get(k).mint));
      const vaults = await connection.getMultipleAccountsInfo(c.map((k) => banks.get(k).insuranceVault));
      c.forEach((k, i) => {
        if (mints[i]) tokenPrograms.set(k, mints[i]!.owner);
        // SPL token account: amount is the u64 at offset 64.
        insurance.set(k, vaults[i] ? BigNumber(vaults[i]!.data.readBigUInt64LE(64).toString()) : BigNumber(0));
      });
    }
  }

  const reserves = new Map<string, any>();
  const kaminoReserveKeys = [...banks.values()]
    .filter((b) => KAMINO_SETUPS.has(Object.keys(b.config.oracleSetup)[0]))
    .map((b) => b.integrationAcc1 as PublicKey);
  if (kaminoReserveKeys.length) {
    const fetched = await user.kaminoProgram.account.reserve.fetchMultiple(kaminoReserveKeys);
    kaminoReserveKeys.forEach((k, i) => fetched[i] && reserves.set(k.toBase58(), fetched[i]));
  }

  // ---- 3. plan ----------------------------------------------------------------------------------
  const skipped = new Map<string, string[]>();
  const skip = (reason: string, account: string) => {
    if (!skipped.has(reason)) skipped.set(reason, []);
    skipped.get(reason)!.push(account);
  };
  const plans: Plan[] = [];
  type IsolatedRow = { account: string; authority: string; bank: string; amount: BigNumber; usd: BigNumber; shortfall: number };
  const isolated: IsolatedRow[] = [];
  /** Accounts bankrupted despite holding isolated collateral (below ISOLATED_MAX_USD). */
  const isolatedWiped = new Map<string, BigNumber>();

  /** Plan one account. Returns "seize" when it still holds >= $0.10 of collateral. */
  const planAccount = (c: { address: string; shortfall: number }, acc: any): Plan | "seize" | null => {
    const plan: Plan = {
      account: new PublicKey(c.address),
      apiShortfall: c.shortfall,
      assetUsd: BigNumber(0),
      legs: [],
      remaining: [],
      kaminoReserves: [],
    };
    let unsupported = "";
    const isolatedHere: IsolatedRow[] = [];
    /** Collateral deleverage can't seize on 0.1.12 (zero init weight). */
    let zeroInitUsd = BigNumber(0);
    for (const b of acc.lendingAccount.balances) {
      if (!b.active) continue;
      const bankKey = b.bankPk.toBase58();
      const bank = banks.get(bankKey);
      if (!bank) { unsupported = `bank ${bankKey} not found`; break; }
      const setup = Object.keys(bank.config.oracleSetup)[0];
      const idx = ORACLE_KEY_INDICES[setup];
      if (!idx) { unsupported = `oracle setup ${setup}`; break; }
      if (JUPLEND_SETUPS.has(setup)) { unsupported = `juplend balance (${setup})`; break; }

      const keys = [b.bankPk, ...idx.map((i) => bank.config.oracleKeys[i] as PublicKey)];
      if (setup === "stakedWithPythPush") {
        keys[4] = bank.config.oracleKeys[3].equals(PublicKey.default)
          ? deriveStakedOnramp(bank.integrationAcc1)
          : bank.config.oracleKeys[3];
      }
      plan.remaining.push(...keys.map(ro));
      if (KAMINO_SETUPS.has(setup)) {
        if (!reserves.has(bank.integrationAcc1.toBase58())) { unsupported = "kamino reserve missing"; break; }
        plan.kaminoReserves.push(bank.integrationAcc1);
      }

      // check_account_bankrupt (Equity) biases against the account: collateral at price - conf,
      // debt at price + conf (the stored confidence is already the program's multiple). Plain
      // prices call near-even accounts solvent that the program would bankrupt.
      const { price: mid, conf } = bankPrice(bank);
      const assetPrice = BigNumber.max(mid.minus(conf), 0);
      const liabPrice = mid.plus(conf);
      const scale = BigNumber(10).pow(bank.mintDecimals);
      const assetShares = wrappedI80F48toBigNumber(b.assetShares);
      if (assetShares.gte(1)) {
        const amount = assetShares.times(wrappedI80F48toBigNumber(bank.assetShareValue)).div(scale);
        if ("isolated" in bank.config.riskTier) {
          isolatedHere.push({ account: c.address, authority: acc.authority.toBase58(), bank: bankKey, amount, usd: amount.times(mid), shortfall: c.shortfall });
        } else {
          plan.assetUsd = plan.assetUsd.plus(amount.times(assetPrice));
          if (wrappedI80F48toBigNumber(bank.config.assetWeightInit).isZero()) {
            zeroInitUsd = zeroInitUsd.plus(amount.times(assetPrice));
          }
        }
      }
      const liabShares = wrappedI80F48toBigNumber(b.liabilityShares);
      if (liabShares.gte(1) && !config.SKIP_BANKS.includes(bankKey)) {
        const native = liabShares.times(wrappedI80F48toBigNumber(bank.liabilityShareValue));
        plan.legs.push({
          bank: b.bankPk,
          shares: liabShares,
          native,
          usd: native.div(scale).times(liabPrice),
          usdMid: native.div(scale).times(mid),
          covered: BigNumber(0),
          socialized: BigNumber(0),
        });
      }
    }
    const isolatedUsd = isolatedHere.reduce((s, r) => s.plus(r.usd), BigNumber(0));
    if (isolatedUsd.gte(config.ISOLATED_MAX_USD)) {
      isolated.push(...isolatedHere);
      skip(`holds isolated collateral >= $${config.ISOLATED_MAX_USD} (set aside)`, c.address);
      return null;
    }
    if (unsupported) { skip(`unsupported: ${unsupported}`, c.address); return null; }
    if (!plan.legs.length) {
      // Sub-share residue (typically left by an earlier bankruptcy) is "empty" on-chain. The P0 API
      // still lists these as bad debt; nothing to do until they can be closed.
      skip("no liability >= 1 share (settled before / sub-share dust, expected)", c.address);
      return null;
    }
    if (plan.assetUsd.gte(BANKRUPT_THRESHOLD_USD)) {
      // Seize only from accounts that are insolvent on-chain, not just per the (possibly stale) API.
      const liabUsd = plan.legs.reduce((s, l) => s.plus(l.usd), BigNumber(0));
      if (zeroInitUsd.gte(BANKRUPT_THRESHOLD_USD)) {
        skip(`collateral >= $${BANKRUPT_THRESHOLD_USD} in zero-init-weight banks (not seizable on 0.1.12)`, c.address);
        return null;
      }
      if (liabUsd.gt(plan.assetUsd.times(config.BANKRUPT_MARGIN))) return "seize";
      skip("not insolvent at cached prices", c.address);
      return null;
    }
    // Every leg re-runs the bankruptcy check (liabs > assets) against what is left after the
    // earlier legs. Settle the largest first and stop once the remaining dust debt no longer
    // exceeds the dust collateral: the account is solvent from then on and the ix would fail
    // with AccountNotBankrupt, reverting the whole tx. BANKRUPT_MARGIN covers live vs cached prices.
    plan.legs.sort((a, b) => b.usd.comparedTo(a.usd) ?? 0);
    let liabsLeft = plan.legs.reduce((s, l) => s.plus(l.usd), BigNumber(0));
    plan.legs = plan.legs.filter((leg) => {
      const keep = liabsLeft.gt(plan.assetUsd.times(config.BANKRUPT_MARGIN));
      liabsLeft = liabsLeft.minus(leg.usd);
      return keep;
    });
    if (!plan.legs.length) { skip("not insolvent at cached prices", c.address); return null; }
    if (isolatedHere.length) isolatedWiped.set(c.address, isolatedUsd);
    return plan;
  };

  const toSeize: { address: string; shortfall: number }[] = [];
  for (const c of candidates) {
    const acc = accounts.get(c.address);
    if (!acc) { skip("account not found", c.address); continue; }
    if (!acc.group.equals(config.GROUP)) { skip("other group", c.address); continue; }
    const p = planAccount(c, acc);
    if (p === "seize") toSeize.push(c);
    else if (p) plans.push(p);
  }

  // ---- 3b. seize remaining collateral first ------------------------------------------------------
  // handle_bankruptcy refuses accounts holding >= $0.10 of collateral. Strip it with the risk
  // admin's deleverage (collateral mode: repay just enough debt to seize the whole position, see
  // deleverage.ts), then re-plan: what is left is pure bad debt.
  if (toSeize.length && !config.SEIZE_FIRST) {
    toSeize.forEach((c) => skip(`collateral >= $${BANKRUPT_THRESHOLD_USD} (SEIZE_FIRST off)`, c.address));
  }
  if (toSeize.length && config.SEIZE_FIRST && !isRiskAdmin) {
    // deleverage signs start/end_deleverage with WALLET, so it can't be simulated before the switch.
    toSeize.forEach((c) => skip(`collateral >= $${BANKRUPT_THRESHOLD_USD} (seizing needs WALLET as risk admin)`, c.address));
  }
  if (toSeize.length && config.SEIZE_FIRST && isRiskAdmin) {
    console.log(`\n====== SEIZING COLLATERAL (${toSeize.length} accounts) ======`);
    const fetchAccount = async (a: string) => program.account.marginfiAccount.fetch(new PublicKey(a));
    for (const c of toSeize) {
      console.log(`\n-- ${c.address}${Number.isFinite(c.shortfall) ? ` (API shortfall $${c.shortfall.toFixed(2)})` : ""}`);
      let failed = "";
      // One deleverage per collateral bank, largest first; balances are re-read before each.
      const collBanks = (accounts.get(c.address).lendingAccount.balances as any[])
        .filter((b) => b.active && wrappedI80F48toBigNumber(b.assetShares).gte(1))
        .map((b) => {
          const bank = banks.get(b.bankPk.toBase58());
          const usd = wrappedI80F48toBigNumber(b.assetShares).times(wrappedI80F48toBigNumber(bank.assetShareValue))
            .div(BigNumber(10).pow(bank.mintDecimals)).times(bankPrice(bank).price);
          return { bankPk: b.bankPk as PublicKey, usd };
        })
        .filter((x) => x.usd.gte(config.SEIZE_MIN_USD))
        .sort((a, b) => b.usd.comparedTo(a.usd) ?? 0);
      for (const { bankPk, usd } of collBanks) {
        const acc = await fetchAccount(c.address);
        const balances = (acc.lendingAccount.balances as any[])
          .filter((b) => b.active)
          .map((b) => {
            const as = wrappedI80F48toBigNumber(b.assetShares);
            const isCollateral = as.gt(0);
            return { bankPk: b.bankPk, isCollateral, shares: isCollateral ? as : wrappedI80F48toBigNumber(b.liabilityShares), hasEmissions: false };
          });
        console.log(`   seize ${symbols.get(bankPk.toBase58()) ?? bankPk.toBase58()} (~$${usd.toFixed(4)})`);
        // Second attempt only after auto-wrapping missing SOL.
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const r = await deleverage(
              SEND,
              { PROGRAM_ID: config.PROGRAM_ID, MODE: "collateral", PARTIAL: false, BANK: bankPk, ACCOUNT: new PublicKey(c.address), BALANCES: balances, LUT: config.DELEVERAGE_LUT },
              config.WALLET,
              new Map(),
              new Map(),
              new Map(),
            );
            if (!r.ok && !r.skipped) failed = `deleverage of ${bankPk.toBase58()} failed (see log above)`;
            break;
          } catch (e: any) {
            if (!(e instanceof InsufficientRepayFunds)) { failed = `deleverage threw: ${String(e?.message ?? e).slice(0, 200)}`; break; }
            const tok = (n: BigNumber) => n.div(BigNumber(10).pow(e.decimals)).toFixed(e.decimals);
            const isSol = e.mint.equals(NATIVE_MINT);
            if (isSol && config.AUTO_WRAP_SOL && attempt === 0) {
              // Missing amount + 5% + 10k lamports for interest accrued before execution.
              const lamports = Number(e.missingNative.times(1.05).integerValue(BigNumber.ROUND_CEIL)) + 10_000;
              if (!SEND) { failed = `would wrap ${(lamports / 1e9).toFixed(9)} SOL first (AUTO_WRAP_SOL), not simulated past that`; break; }
              await wrapSol(user, lamports);
              console.log(`   wrapped ${(lamports / 1e9).toFixed(9)} SOL`);
              continue;
            }
            failed = `wallet short of ${e.mint.toBase58()}: need ${tok(e.neededNative)}, have ${tok(e.haveNative)}`;
            break;
          }
        }
        if (failed) break;
        await sleep(config.PACE_MS);
      }
      if (failed) { console.log(`   FAILED: ${failed}`); skip(`collateral >= $${BANKRUPT_THRESHOLD_USD}: seize failed`, c.address); continue; }
      if (!SEND) { skip(`collateral >= $${BANKRUPT_THRESHOLD_USD}: seize simulated (bankrupts on the SEND run)`, c.address); continue; }

      // Re-read the account and the banks it touches, then plan the bankruptcy on what is left.
      const acc = await fetchAccount(c.address);
      const touched = (acc.lendingAccount.balances as any[]).filter((b) => b.active).map((b) => b.bankPk as PublicKey);
      (await program.account.bank.fetchMultiple(touched)).forEach((b, i) => b && banks.set(touched[i].toBase58(), b));
      accounts.set(c.address, acc);
      const p = planAccount(c, acc);
      if (p === "seize") skip(`collateral >= $${BANKRUPT_THRESHOLD_USD}: still above after seizing`, c.address);
      else if (p) { plans.push(p); console.log(`   seized; bankruptcy planned ($${p.legs.reduce((s, l) => s.plus(l.usdMid), BigNumber(0)).toFixed(4)})`); }
    }
  }

  // ---- 4. insurance / socialization / kill guard -------------------------------------------------
  type BankImpact = { n: number; native: BigNumber; usd: BigNumber; covered: BigNumber; socialized: BigNumber; deposits: BigNumber; killSkipped: number };
  const impact = new Map<string, BankImpact>();
  const insRemaining = new Map(insurance);
  const depRemaining = new Map<string, BigNumber>();
  for (const [k, b] of banks)
    depRemaining.set(k, wrappedI80F48toBigNumber(b.totalAssetShares).times(wrappedI80F48toBigNumber(b.assetShareValue)));

  for (const plan of plans) {
    plan.legs = plan.legs.filter((leg) => {
      const k = leg.bank.toBase58();
      const im = impact.get(k) ?? { n: 0, native: BigNumber(0), usd: BigNumber(0), covered: BigNumber(0), socialized: BigNumber(0), deposits: depRemaining.get(k)!, killSkipped: 0 };
      impact.set(k, im);
      const ins = insRemaining.get(k)!;
      const covered = BigNumber.min(leg.native, ins);
      const loss = leg.native.minus(covered);
      const dep = depRemaining.get(k)!;
      // socialize_loss kills the bank when total deposit value <= loss (including 0 <= 0).
      if (dep.lte(loss) && !config.ALLOW_KILL_BANKS.includes(k)) {
        im.killSkipped++;
        return false;
      }
      insRemaining.set(k, ins.minus(covered));
      depRemaining.set(k, dep.minus(loss));
      leg.covered = covered;
      leg.socialized = loss;
      im.n++;
      im.native = im.native.plus(leg.native);
      im.usd = im.usd.plus(leg.usdMid);
      im.covered = im.covered.plus(covered);
      im.socialized = im.socialized.plus(loss);
      return true;
    });
  }
  const runnable = plans.filter((p) => p.legs.length);
  plans.filter((p) => !p.legs.length).forEach((p) => skip("every leg would kill its bank", p.account.toBase58()));

  console.log("\n====== PER-BANK IMPACT ======");
  console.log(`${"bank".padEnd(45)} ${"sym".padEnd(10)} ${"legs".padStart(5)} ${"bad debt $".padStart(11)} ${"insurance %".padStart(11)} ${"socialized % of deposits".padStart(25)} ${"kill-skipped".padStart(12)}`);
  const totalUsd = [...impact.values()].reduce((s, x) => s.plus(x.usd), BigNumber(0));
  for (const [k, im] of [...impact].sort((a, b) => b[1].usd.comparedTo(a[1].usd) ?? 0)) {
    const insPct = im.native.isZero() ? "-" : im.covered.div(im.native).times(100).toFixed(1) + "%";
    const socPct = im.deposits.isZero() ? "n/a" : im.socialized.div(im.deposits).times(100).toFixed(4) + "%";
    const state = Object.keys(banks.get(k).config.operationalState)[0];
    console.log(`${k.padEnd(45)} ${(symbols.get(k) ?? "?").padEnd(10)} ${String(im.n).padStart(5)} ${im.usd.toFixed(2).padStart(11)} ${insPct.padStart(11)} ${socPct.padStart(25)} ${String(im.killSkipped).padStart(12)}  ${state}`);
  }
  console.log(`total: ${runnable.length} accounts, ${runnable.reduce((s, p) => s + p.legs.length, 0)} legs, $${totalUsd.toFixed(2)}`);
  fs.mkdirSync(config.LOG_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (isolated.length) {
    const isoFile = path.join(config.LOG_DIR, `bankruptcy_isolated_${stamp}.tsv`);
    fs.writeFileSync(
      isoFile,
      "account\tauthority\tapiShortfallUsd\tisolatedBank\tsymbol\tamount\tusd\n" +
        isolated
          .map((r) => [r.account, r.authority, r.shortfall.toFixed(2), r.bank, symbols.get(r.bank) ?? "", r.amount.toFixed(6), r.usd.toFixed(4)].join("\t"))
          .join("\n") + "\n",
    );
    const n = new Set(isolated.map((r) => r.account)).size;
    const usd = isolated.reduce((s, r) => s.plus(r.usd), BigNumber(0));
    console.log(`\n${n} accounts hold isolated collateral >= $${config.ISOLATED_MAX_USD} ($${usd.toFixed(2)}): NOT bankrupted, written to ${isoFile}`);
  }
  const wiped = runnable.map((p) => isolatedWiped.get(p.account.toBase58())).filter((v): v is BigNumber => !!v);
  if (wiped.length) {
    const usd = wiped.reduce((s, v) => s.plus(v), BigNumber(0));
    console.log(`${wiped.length} accounts hold isolated collateral below $${config.ISOLATED_MAX_USD} ($${usd.toFixed(4)} total): bankrupted, that collateral is written off`);
  }
  console.log("\n====== SKIPPED ======");
  for (const [reason, accs] of skipped)
    console.log(`${reason}: ${accs.length}${accs.length <= 10 ? "  " + accs.join(" ") : "  " + accs.slice(0, 10).join(" ") + " ..."}`);

  // ---- 5. transactions --------------------------------------------------------------------------
  const ixsFor = async (plan: Plan, as: PublicKey): Promise<TransactionInstruction[]> => {
    const out: TransactionInstruction[] = [];
    for (const r of plan.kaminoReserves) {
      const reserve = reserves.get(r.toBase58());
      out.push(await simpleRefreshReserve(user.kaminoProgram, r, reserve.lendingMarket, reserve.config.tokenInfo.scopeConfiguration.priceFeed));
    }
    for (const leg of plan.legs) {
      const k = leg.bank.toBase58();
      const bank = banks.get(k);
      const tokenProgram = tokenPrograms.get(k)!;
      const remaining = tokenProgram.equals(TOKEN_2022_PROGRAM_ID) ? [ro(bank.mint), ...plan.remaining] : plan.remaining;
      out.push(
        await program.methods
          .lendingPoolHandleBankruptcy()
          .accountsPartial({ group: config.GROUP, signer: as, bank: leg.bank, marginfiAccount: plan.account, tokenProgram })
          .remainingAccounts(remaining)
          .instruction(),
      );
    }
    return out;
  };

  /** Who signs the bankruptcy ixs: the wallet when sending; the current risk admin in a dry run
   *  before the switch (an extra signer, so txs are packed for that larger layout too). */
  const txSigner = SEND ? wallet : signer;
  const rpcUrl: string = (connection as any).rpcEndpoint;
  /** v1 tx: compute budget is in the message config, no ComputeBudget ixs, no lookup tables. */
  const compile = (ixs: TransactionInstruction[], units: number, blockhash = PublicKey.default.toBase58()) =>
    compileV1(wallet, ixs, blockhash, {
      priorityFeeLamports: config.PRIORITY_FEE_LAMPORTS,
      computeUnitLimit: units,
      loadedAccountsDataSizeLimit: V1_MAX_LOADED_DATA,
    });
  /** True if the ixs fit one v1 tx (64 keys, 4096 bytes). */
  const fits = (ixs: TransactionInstruction[]) => {
    try {
      compile(ixs, V1_MAX_COMPUTE_UNITS);
      return true;
    } catch {
      return false;
    }
  };
  const describe = (err: any, logs: string[] | null) => {
    const custom = err?.InstructionError?.[1]?.Custom;
    const name = custom !== undefined ? idlErrors.get(custom) ?? `Custom(${custom})` : JSON.stringify(err);
    const last = (logs ?? []).filter((l) => l.includes("Error") || l.includes("failed")).slice(-1)[0] ?? "";
    return `${name}${last ? " | " + last.slice(0, 160) : ""}`;
  };

  // Pack accounts greedily. An account that doesn't fit a v1 tx on its own (> 64 distinct keys)
  // can't be settled at all without a LUT, which v1 doesn't support: it is reported as failed.
  type Batch = Plan[];
  const batches: Batch[] = [];
  const tooBig: Plan[] = [];
  {
    let cur: Plan[] = [];
    let curIxs: TransactionInstruction[] = [];
    for (const plan of runnable) {
      const ixs = await ixsFor(plan, txSigner);
      if (!fits(ixs)) { tooBig.push(plan); continue; }
      if (cur.length < config.MAX_ACCOUNTS_PER_TX && fits([...curIxs, ...ixs])) {
        cur.push(plan);
        curIxs.push(...ixs);
      } else {
        if (cur.length) batches.push(cur);
        cur = [plan];
        curIxs = [...ixs];
      }
    }
    if (cur.length) batches.push(cur);
  }
  const lamportsPerTx = 5000 + config.PRIORITY_FEE_LAMPORTS;
  const balance = await connection.getBalance(wallet);
  console.log(`\n${batches.length} v1 txs, est. fees ~${((batches.length * lamportsPerTx) / 1e9).toFixed(4)} SOL (more if batches split on failure); wallet has ${(balance / 1e9).toFixed(4)} SOL`);

  const logFile = path.join(config.LOG_DIR, `bankruptcy_${SEND ? "send" : "dryrun"}_${stamp}.csv`);
  fs.writeFileSync(logFile, "status,account,bank,symbol,bad_debt_native,bad_debt_usd,insurance_native,socialized_native,signature,error\n");
  const outcomes: Outcome[] = [];
  const record = (o: Outcome) => {
    outcomes.push(o);
    for (const leg of o.plan.legs) {
      const k = leg.bank.toBase58();
      fs.appendFileSync(logFile, [o.status, o.plan.account.toBase58(), k, symbols.get(k) ?? "", leg.native.toFixed(0), leg.usdMid.toFixed(6), leg.covered.toFixed(0), leg.socialized.toFixed(0), o.signature ?? "", (o.error ?? "").replace(/[,\n]/g, ";")].join(",") + "\n");
    }
  };

  /** Simulate (and, when SEND, send) one tx covering `batch`. Returns the error, if any. */
  const run = async (batch: Batch): Promise<string | undefined> => {
    const ixs = (await Promise.all(batch.map((p) => ixsFor(p, txSigner)))).flat();
    let sim;
    try {
      // Non-wallet signers (dry run before the admin switch) get zero sigs; sigVerify is off.
      sim = await simulateV1(rpcUrl, signV1(compile(ixs, V1_MAX_COMPUTE_UNITS), [(user.wallet as any).payer]).bytes);
    } catch (e: any) {
      return `simulate failed: ${String(e?.message ?? e).slice(0, 200)}`;
    } finally {
      await sleep(config.PACE_MS);
    }
    if (sim.err) return describe(sim.err, sim.logs);
    if (!SEND) {
      batch.forEach((plan) => record({ status: "simulated", plan }));
      return undefined;
    }
    // Live CU drifts from the sim; the v1 fee is flat, so pad generously (within the 1.4M cap).
    const units = Math.min(V1_MAX_COMPUTE_UNITS, Math.ceil((sim.unitsConsumed ?? 1_000_000) * 1.6) + 50_000);
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const { bytes } = signV1(compile(ixs, units, blockhash), [(user.wallet as any).payer]);
    try {
      const signature = await sendV1(rpcUrl, bytes, { skipPreflight: true, maxRetries: 3 });
      const conf = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
      if (conf.value.err) return `confirmed with error ${JSON.stringify(conf.value.err)} (${signature})`;
      batch.forEach((plan) => record({ status: "settled", plan, signature }));
      return undefined;
    } catch (e: any) {
      return `send failed: ${String(e?.message ?? e).slice(0, 200)}`;
    }
  };

  const settle = async (batch: Batch) => {
    const err = await run(batch);
    if (!err) return;
    if (batch.length === 1) {
      const plan = batch[0];
      // Every leg re-runs the full health check, so an account with many debts can blow the 1.4M
      // CU cap in one tx. Settle it one leg per tx instead, largest first (the order the legs
      // are planned in, so each later leg still sees liabs > assets).
      if (plan.legs.length > 1 && /exceeded CUs|ComputationalBudgetExceeded/.test(err)) {
        console.log(`  ${plan.account.toBase58()}: over the CU cap, splitting into ${plan.legs.length} txs (one per leg)`);
        for (const leg of plan.legs) await settle([{ ...plan, legs: [leg] }]);
        return;
      }
      record({ status: "failed", plan, error: err });
      console.log(`  FAIL ${batch[0].account.toBase58()}: ${err}`);
      return;
    }
    // One bad account shouldn't block the rest: retry individually.
    for (const plan of batch) await settle([plan]);
  };

  for (const plan of tooBig) {
    record({ status: "failed", plan, error: "too many keys for a v1 tx (> 64)" });
    console.log(`  TOO BIG ${plan.account.toBase58()}`);
  }

  let i = 0;
  for (const batch of batches) {
    i++;
    await settle(batch);
    if (i % 25 === 0 || i === batches.length)
      console.log(`[${i}/${batches.length}] ok=${outcomes.filter((o) => o.status !== "failed").length} failed=${outcomes.filter((o) => o.status === "failed").length}`);
  }

  // ---- 6. summary ---------------------------------------------------------------------------------
  const by = (s: Outcome["status"]) => outcomes.filter((o) => o.status === s);
  const usdOf = (os: Outcome[]) => os.reduce((s, o) => s.plus(o.plan.legs.reduce((t, l) => t.plus(l.usdMid), BigNumber(0))), BigNumber(0));
  console.log("\n====== RUN SUMMARY ======");
  // Split accounts produce one outcome per leg, so count distinct accounts.
  const nAcc = (os: Outcome[]) => new Set(os.map((o) => o.plan.account.toBase58())).size;
  console.log(`${SEND ? "settled" : "simulated OK"}: ${nAcc(by(SEND ? "settled" : "simulated"))} accounts, $${usdOf(by(SEND ? "settled" : "simulated")).toFixed(2)}`);
  console.log(`failed:   ${nAcc(by("failed"))} accounts, $${usdOf(by("failed")).toFixed(2)}`);
  const reasons = new Map<string, number>();
  by("failed").forEach((o) => reasons.set(o.error!.split(" | ")[0], (reasons.get(o.error!.split(" | ")[0]) ?? 0) + 1));
  for (const [r, n] of reasons) console.log(`  ${n} x ${r}`);
  console.log(`skipped before simulation: ${[...skipped.values()].reduce((s, a) => s + a.length, 0)} (see SKIPPED above)`);
  console.log(`log: ${logFile}`);
  if (SEND) console.log("\nNext: revert RISK_ADMIN via Squads if it was switched for this run.");
}

/** Move `lamports` of SOL into the wallet's wSOL ATA (created if missing). Sent as a v1 tx. */
async function wrapSol(user: ReturnType<typeof commonSetup>, lamports: number) {
  const payer = (user.wallet as any).payer;
  const owner = payer.publicKey;
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, owner, true);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, NATIVE_MINT),
    SystemProgram.transfer({ fromPubkey: owner, toPubkey: ata, lamports }),
    createSyncNativeInstruction(ata),
  ];
  const rpcUrl: string = (user.connection as any).rpcEndpoint;
  const { blockhash, lastValidBlockHeight } = await user.connection.getLatestBlockhash("confirmed");
  const { bytes } = signV1(
    compileV1(owner, ixs, blockhash, { priorityFeeLamports: config.PRIORITY_FEE_LAMPORTS, computeUnitLimit: 60_000, loadedAccountsDataSizeLimit: V1_MAX_LOADED_DATA }),
    [payer],
  );
  const signature = await sendV1(rpcUrl, bytes, { skipPreflight: false });
  const conf = await user.connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (conf.value.err) throw new Error(`wrap SOL failed: ${JSON.stringify(conf.value.err)} (${signature})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
