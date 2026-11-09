# eva01 e2e: sandwich liquidation and fallback — stage setup brief

Audience: the agent working in this repo (mrgn-ts-scripts) that will create/extend the staging
fixtures, starting from `liquidation_e2e_config.json`, `liquidation_e2e_state.json` and
`scripts/tests/create_liquidatable_user_e2e.ts`. Goal: produce liquidatable accounts that drive
eva01 (branch `stage`, commits `6a1880d` + `7120c88`) through each of its execution paths.

## What eva01 does (as of these commits)

For every liquidatable account, eva's inventory strategy tries two plans in order:

1. **Sandwich, one tx**: init-record (if needed) → venue refreshes → `start_liquidation` →
   withdraw collateral → DEX swap collateral→debt (in-tx) → repay → `end_liquidation`.
   The swap's min-out must cover the full repay + min_profit. The tx is simulated during
   assembly; only if assembly or that simulation fails does eva fall back.
2. **Fallback, two txs**: `[buy debt shortfall with swap_mint] [liquidate without swap]`.
   If the liquidator wallet already holds enough of the debt mint, the buy tx is omitted.

The executor then simulates the plan as a Jito bundle and submits it (sequential RPC on infra
errors). Oversized txs are rescued with a temporary lookup table (LUT) — created, extended and
later deactivated on-chain by the liquidator wallet. **LUTs do not help with the runtime limit of
64 locked accounts per tx**; a plan over that limit fails assembly immediately
(`transaction loads N accounts (max 64)`) and falls back, with no temp LUT created.

Swap routing is superagg restricted to Jupiter, Titan, DFlow + the ATA program. The deployed
staging program (redeployed 2026-10-15, includes PR #703) whitelists exactly those between
start/end, so routes are valid on-chain.

## Test cases to stage

Observation-account cost per position (bank + oracle accounts, all loaded by `start_liquidation`
and the withdraw ix): plain Pyth/Scope bank ≈ 2, Kamino/JupLend ≈ 3, staked ≈ 5. Fixed overhead
of a liquidation tx ≈ 15–20 unique accounts; a swap route adds ≈ 20–30 more.

| Case | Liquidatee shape | Expected path | Log/chain markers |
|---|---|---|---|
| A. Clean sandwich | 2–3 positions (1 collateral + 1–2 debts), banks covered by existing group LUTs | One tx, swap between withdraw and repay | `selling … in-tx via …`; single bundle tx with Jup/Titan/DFlow ix inside the receivership |
| B. Sandwich + temp LUT | Same as A but banks **not** covered by any group LUT (fresh test banks), or ~5–8 positions, so the tx passes 1232 bytes while staying well under 64 locks | One tx + temp LUT create/extend before, deactivate after | Same as A, plus LUT txs from the liquidator wallet |
| C. Lock-limit fallback | ~12–14 plain-Pyth positions (or fewer venue/staked ones): obs + fixed + swap > 64 locks, obs + fixed alone < 64 | Sandwich assembly fails fast → `[buy][liquidate]` | `not selling the collateral in-tx … (transaction loads N accounts (max 64)); buying the liability instead`, then `buying shortfall of …`; 2-tx bundle; no temp LUT |
| D. Fallback, wallet-covered | Same account as C; pre-fund the liquidator wallet with enough of the debt mint | Fallback without buy tx | `wallet already covers … no buy needed`; single liquidate tx |

Do **not** max the account at 16 positions: the fallback's liquidate tx carries the same
observation accounts without the swap, and above ~64 locks it fails too, testing nothing. Verify
case C's boundary empirically (count unique keys of the built tx or simulate) rather than trusting
the estimates.

## Constraints on every staged account

- Debt > 0 and maintenance health < 0 (eva only evaluates accounts with liabilities).
- Total deposits value ≥ $0.10 (program `BANKRUPT_THRESHOLD`), and expected liquidator profit
  must clear eva's `MIN_PROFIT` env (prod uses 0.5; ask for the staging value or size debt at a
  few hundred dollars so tagging/premium games don't delay the test).
- Every bank's oracle must be a **new push-program Pyth feed** (owner `rec2HHDD…`, shard-0 PDA of
  `pyt2F414…`) that is actively cranked. Several existing staging banks point at dead
  legacy-receiver feeds (owner `rec5EKMG…`, ~47 days stale: PYUSD `9zXQxpYH…`, USDS `DyYBBWEi…`);
  any account touching those is unevaluable (`PythPushStalePrice`) and will poison the test.
- **No Drift banks.** eva removed Drift support entirely (`96fed9b get rid of drift`); the
  `DRIFT_*` entries in `liquidation_e2e_config.json` are from the older harness. An account with
  a Drift position cannot be evaluated.
- Collateral and debt must be real routable mints: the sandwich needs a collateral→debt route, the
  fallback needs swap_mint(USDC)→debt, and the rebalancer later sells collateral→USDC. All on
  Jupiter/Titan/DFlow only.
- Do not force failures via a debt mint with no route: that error quarantines the mint and eva
  silently skips the account on retries, so the fallback never runs either.

## eva01 env checklist for the run

- `MARGINFI_GROUP_KEY` = the test group these accounts live in (state file currently says
  `C6qoTGGZNFurDRdmcgwVB2LYXu4jQ2invnSBCp5CAwei`; eva's staging deploy historically pointed at
  `FCPfpHA69EbS8f9KKSreTRkXbzFpunsKuYf5qNmnJjpo` — they must match).
- `EXCLUDED_LIQUIDATION_MINTS` must not contain the chosen debt/collateral mints. Note prod
  excludes PYUSD (`2b1kV6…`), which is this harness's `DEBT_MINT` — if the staging env copies
  that list, eva will skip every staged account.
- Liquidator wallet funded with: SOL (fees, LUT rent), USDC (fallback buys), and for case D the
  debt mint itself. ATAs are created by eva automatically at startup.
- `PYTH_CRANKER_ENABLED=true` only matters if a bank's sponsored feed goes quiet; with fresh
  feeds it can stay off.

## What success looks like, per case

- A/B: one `StartLiquidation … EndLiquidation` tx containing a swap ix; eva keeps the leftover
  debt tokens (profit) and the rebalancer later sells them to USDC.
- C: the exact log line `not selling the collateral in-tx for <account> (…); buying the liability
  instead`, followed by a 2-tx bundle; seized collateral lands in the wallet and is rebalanced.
- D: same entry log line as C but with `wallet already covers … no buy needed` and a 1-tx plan.
- All cases: no stale `ScopeInvalidEntry` / clock noise (fixed in `7120c88`), and every temp LUT
  created is deactivated afterwards.
