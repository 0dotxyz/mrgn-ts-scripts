import {
  PublicKey,
  TransactionInstruction,
  VersionedTransaction,
  TransactionMessage,
  AddressLookupTableAccount,
  Transaction,
} from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import { bigNumberToWrappedI80F48, WrappedI80F48 } from "@mrgnlabs/mrgn-common";
import { bs58 } from "@coral-xyz/anchor/dist/cjs/utils/bytes";
import { commonSetup } from "../../lib/common-setup";
import { InterestRateConfigOpt1_6 } from "../common/types";

/**
 * If true, send the txs. If false, output the unsigned b58 v0 txs to console.
 */
const sendTx = false;
/**
 * If true, outputs/sends one v0 tx with all the config instructions.
 * If false, preserves the existing one-tx-per-bank behavior.
 */
const collate = true;

export type BankConfigPair = {
  bank: PublicKey;
  config: BankConfigOptRaw;
};

export type Config = {
  PROGRAM_ID: string;
  ADMIN: PublicKey;
  LUT: PublicKey;

  /**
   * Exclude if not using MS
   */
  MULTISIG_PAYER?: PublicKey;

  /**
   * Array of banks and their corresponding config overrides.
   */
  BANKS: BankConfigPair[];
};

const config: Config = {
  PROGRAM_ID: "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA",
  ADMIN: new PublicKey("CYXEgwbPHu2f9cY3mcUkinzDoDcsSan7myh1uBvYRbEw"),
  //MULTISIG_PAYER: new PublicKey("CYXEgwbPHu2f9cY3mcUkinzDoDcsSan7myh1uBvYRbEw"),

  LUT: new PublicKey("CQ8omkUwDtsszuJLo9grtXCeEyDU4QqBLRv9AjRDaUZ3"),
  MULTISIG_PAYER: new PublicKey("CYXEgwbPHu2f9cY3mcUkinzDoDcsSan7myh1uBvYRbEw"),

  // Operational USDS banks; collate all entries into one transaction.
  BANKS: [
    "4VgNUPbdTNJ6a8NcLZDrjqtxpRk1fK7NDpMBSmvGVwHn",
    "8J7nwjQwKTFmx1FkhGN2YeKhMTC6r7kZnHAK8hLK7rLm",
    "FDsf8sj6SoV313qrA91yms3u5b3P4hBxEPvanVs8LtJV",
    "FLwQ2tV4gPHKWY1jwdB3Hp8Z18nU4WngvNgJn3qZVGd7",
  ].map((bank) => ({
    bank: new PublicKey(bank),
    config: {
      ...bankConfigOptDefault(),
      interestRateConfig: null,
      operationalState: { reduceOnlyWithBorrowingPower: {} },
    },
  })),
};

export function bankConfigOptDefault(): BankConfigOptRaw {
  const bankConfigOpt: BankConfigOptRaw = {
    assetWeightInit: null, // I80, a %
    assetWeightMaint: null, // I80, a %
    liabilityWeightInit: null, // I80, a %
    liabilityWeightMaint: null, // I80, a %
    depositLimit: null, // BN, in native token
    borrowLimit: null, // BN, in native token
    riskTier: null, // { collateral: {} } or { isolated: {} }
    assetTag: null, // 0 - Default, 1 - SOL, 2 - STAKED COLLATERAL
    totalAssetValueInitLimit: null, // BN, in $
    interestRateConfig: {
      protocolOriginationFee: null, // I80, a %
      protocolIrFee: null, // I80, a %
      protocolFixedFeeApr: null, // I80, a %
      insuranceIrFee: null, // I80, a %
      insuranceFeeFixedApr: null, // I80, a %
      zeroUtilRate: null, // u32, a % (out of 1000)
      hundredUtilRate: null, // u32, a % (out of 1000)
      points: null, // pairs of u32 util/rate pairs (out of 100 and 1000 respectively)
    },
    operationalState: { operational: {} }, // { reduceOnly: {} } or { paused: {} }
    oracleMaxAge: null, // number, in seconds
    oracleMaxConfidence: null, // number, a % out of 100%, as u32, e.g. 10% = u32MAX * 0.10
    permissionlessBadDebtSettlement: null, // true or false
    freezeSettings: null,
    tokenlessRepaymentsAllowed: null,
    liquidationLiquidatorFee: null, // u32, a % out of 100%, e.g. 2.5% = u32MAX * 0.025
    liquidationInsuranceFee: null, // u32, same encoding as above
    circuitBreakerEnabled: null, // true or false
    cbDeviationBpsTiers: null, // [u16; 3], in bps
    cbTierDurationsSeconds: null, // [u16; 3], in seconds
    cbEscalationWindowMult: null, // u8
    cbEmaAlphaBps: null, // u16, in bps
    cbWindowSeconds: null, // u32, in seconds
    cbWindowMaxUpBps: null, // u16, in bps
    cbWindowMaxDownBps: null, // u16, in bps
  };
  return bankConfigOpt;
}

async function main() {
  await configBank(sendTx, config, "/.keys/staging-deploy.json", collate);
}

export async function configBank(
  sendTx: boolean,
  config: Config,
  walletPath: string,
  collateTx = false,
) {
  if (config.BANKS.length === 0) {
    throw new Error("Config.BANKS is empty - nothing to do.");
  }

  const user = commonSetup(
    sendTx,
    config.PROGRAM_ID,
    walletPath,
    config.MULTISIG_PAYER,
  );

  const program = user.program;
  const connection = user.connection;

  // Fetch LUT (hard-coded in config). If not found, we still proceed without it.
  let luts: AddressLookupTableAccount[] = [];
  const lutLookup = await connection.getAddressLookupTable(config.LUT);
  if (!lutLookup || !lutLookup.value) {
    console.warn(
      `Warning: LUT ${config.LUT.toBase58()} not found on-chain. Proceeding without it.`,
    );
    luts = [];
  } else {
    luts = [lutLookup.value];
  }

  // Choose payer: if broadcasting now, use the local wallet; otherwise, use multisig payer.
  let payerKey = user.wallet.publicKey;
  if (!sendTx) {
    if (!config.MULTISIG_PAYER) {
      throw new Error("MULTISIG_PAYER must be set when sendTx = false");
    }
    payerKey = config.MULTISIG_PAYER;
  }

  const instructions: TransactionInstruction[] = [];

  for (let i = 0; i < config.BANKS.length; i++) {
    const entry = config.BANKS[i];

    const ix = await program.methods
      .lendingPoolConfigureBank(entry.config)
      .accounts({
        bank: entry.bank,
      })
      .accountsPartial({
        admin: config.ADMIN,
      })
      .instruction();

    instructions.push(ix);
  }

  if (collateTx) {
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash();

    const v0Message = new TransactionMessage({
      payerKey,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message(luts);
    const v0Tx = new VersionedTransaction(v0Message);

    if (sendTx) {
      v0Tx.sign([user.wallet.payer]);
      const signature = await connection.sendTransaction(v0Tx, {
        maxRetries: 2,
      });
      await connection.confirmTransaction(
        { signature, blockhash, lastValidBlockHeight },
        "confirmed",
      );

      console.log("tx signature:", signature);
    } else {
      const base58Transaction = bs58.encode(v0Tx.serialize());
      console.log("Base58-encoded transaction:", base58Transaction);
    }

    return;
  }

  for (const ix of instructions) {
    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash();

    if (sendTx) {
      const v0Message = new TransactionMessage({
        payerKey,
        recentBlockhash: blockhash,
        instructions: [ix],
      }).compileToV0Message(luts);
      const v0Tx = new VersionedTransaction(v0Message);

      v0Tx.sign([user.wallet.payer]);
      const signature = await connection.sendTransaction(v0Tx, {
        maxRetries: 2,
      });
      await connection.confirmTransaction(
        { signature, blockhash, lastValidBlockHeight },
        "confirmed",
      );

      console.log("tx signature:", signature);
    } else {
      // Legacy transaction output for existing Squads/offline split flow.
      const transaction = new Transaction().add(ix);
      transaction.feePayer = payerKey;
      transaction.recentBlockhash = blockhash;
      const serializedTransaction = transaction.serialize({
        requireAllSignatures: false,
        verifySignatures: false,
      });
      const base58Transaction = bs58.encode(serializedTransaction);
      console.log("Base58-encoded transaction:", base58Transaction);
    }
  }
}

const ASSET_TAG_DEFAULT = 0;
const ASSET_TAG_SOL = 1;
const ASSET_TAG_STAKED = 2;

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
  });
}

type BankConfigOptRaw = {
  assetWeightInit: WrappedI80F48 | null;
  assetWeightMaint: WrappedI80F48 | null;

  liabilityWeightInit: WrappedI80F48 | null;
  liabilityWeightMaint: WrappedI80F48 | null;

  depositLimit: BN | null;
  borrowLimit: BN | null;
  riskTier: { collateral: {} } | { isolated: {} } | null;
  assetTag: number | null;
  totalAssetValueInitLimit: BN | null;

  interestRateConfig: InterestRateConfigOpt1_6 | null;
  operationalState:
    | { paused: {} }
    | { operational: {} }
    | { reduceOnly: {} }
    | { reduceOnlyWithBorrowingPower: {} }
    | null;

  oracleMaxConfidence: number | null;
  oracleMaxAge: number | null;
  permissionlessBadDebtSettlement: boolean | null;
  freezeSettings: boolean | null;
  tokenlessRepaymentsAllowed: boolean | null;

  /** Per-bank liquidation fees, as u32 where u32MAX = 100% (0 => default 2.5%) */
  liquidationLiquidatorFee: number | null;
  liquidationInsuranceFee: number | null;

  circuitBreakerEnabled: boolean | null;
  cbDeviationBpsTiers: [number, number, number] | null;
  cbTierDurationsSeconds: [number, number, number] | null;
  cbEscalationWindowMult: number | null;
  cbEmaAlphaBps: number | null;
  cbWindowSeconds: number | null;
  cbWindowMaxUpBps: number | null;
  cbWindowMaxDownBps: number | null;
};
