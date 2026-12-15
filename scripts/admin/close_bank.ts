import {
  AccountMeta,
  Connection,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { bs58 } from "@coral-xyz/anchor/dist/cjs/utils/bytes";
import { Program } from "@coral-xyz/anchor";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { commonSetup } from "../../lib/common-setup";
import { Marginfi } from "../../idl/marginfi";
import {
  deriveFeeVaultAuthority,
  deriveInsuranceVaultAuthority,
  deriveLiquidityVaultAuthority,
} from "../common/pdas";

const sendTx = false;

type Config = {
  PROGRAM_ID: string;
  BANKS: PublicKey[];
  FORCE?: boolean;
  /** 0.1.13+: also close the (empty) liquidity/insurance/fee vaults and reclaim their rent. */
  CLOSE_VAULTS?: boolean;
  MULTISIG?: PublicKey;
  LUT?: PublicKey;
};

const config: Config = {
  PROGRAM_ID: "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA",
  BANKS: [
    "11111111111111111111111111111111",
  ].map((b) => new PublicKey(b)),
  FORCE: true,
  CLOSE_VAULTS: false,
  MULTISIG: new PublicKey("CYXEgwbPHu2f9cY3mcUkinzDoDcsSan7myh1uBvYRbEw"),
  LUT: new PublicKey("UzGyBno8GEZDapsj1FAy11aquXby1wkxeeDa4Y5TdPN"),
};

async function main() {
  await closeBank(sendTx, config, "/.config/stage/id.json");
}

export async function closeBank(sendTx: boolean, config: Config, walletPath: string) {
  const user = commonSetup(
    sendTx,
    config.PROGRAM_ID,
    walletPath,
    config.MULTISIG,
  );
  const program = user.program;
  const connection = user.connection;

  const transaction = new Transaction();
  for (const bank of config.BANKS) {
    transaction.add(
      await program.methods
        .lendingPoolCloseBank(config.FORCE ?? false)
        .accounts({
          bank,
        })
        .remainingAccounts(
          config.CLOSE_VAULTS ? await vaultAccounts(program, connection, bank) : [],
        )
        .instruction()
    );
  }

  if (sendTx) {
    try {
      const signature = await sendAndConfirmTransaction(connection, transaction, [user.wallet.payer]);
      console.log("Transaction signature:", signature);
    } catch (error) {
      console.error("Transaction failed:", error);
    }
  } else if (config.LUT) {
    const lut = (await connection.getAddressLookupTable(config.LUT)).value;
    if (!lut) throw new Error(`LUT ${config.LUT} not found`);
    const inLut = new Set(lut.state.addresses.map((a) => a.toBase58()));
    const missing = transaction.instructions
      .flatMap((ix) => ix.keys)
      .filter((k) => !k.isSigner && !inLut.has(k.pubkey.toBase58()))
      .filter((k) => !k.pubkey.equals(SYSVAR_INSTRUCTIONS_PUBKEY))
      .filter((k) => !k.pubkey.equals(TOKEN_PROGRAM_ID) && !k.pubkey.equals(TOKEN_2022_PROGRAM_ID))
      .map((k) => k.pubkey.toBase58());
    if (missing.length > 0) throw new Error(`LUT is missing: ${[...new Set(missing)].join(", ")}`);
    const { blockhash } = await connection.getLatestBlockhash();
    const tx = new VersionedTransaction(
      new TransactionMessage({
        payerKey: config.MULTISIG!,
        recentBlockhash: blockhash,
        instructions: transaction.instructions,
      }).compileToV0Message([lut])
    );
    console.log(`${config.BANKS.length} banks, ${tx.serialize().length} bytes`);
    console.log("Base58-encoded transaction:", bs58.encode(tx.serialize()));
  } else {
    transaction.feePayer = config.MULTISIG;
    const { blockhash } = await connection.getLatestBlockhash();
    transaction.recentBlockhash = blockhash;
    const serializedTransaction = transaction.serialize({
      requireAllSignatures: false,
      verifySignatures: false,
    });
    console.log("Base58-encoded transaction:", bs58.encode(serializedTransaction));
  }
}

/** `close_bank`'s optional vault accounts: the token program, then each vault and its authority. */
async function vaultAccounts(
  program: Program<Marginfi>,
  connection: Connection,
  bankPk: PublicKey,
): Promise<AccountMeta[]> {
  const bank = await program.account.bank.fetch(bankPk);
  const tokenProgram = (await connection.getAccountInfo(bank.mint))!.owner;
  const pid = program.programId;
  const vaults: [PublicKey, PublicKey][] = [
    [bank.liquidityVault, deriveLiquidityVaultAuthority(pid, bankPk)[0]],
    [bank.insuranceVault, deriveInsuranceVaultAuthority(pid, bankPk)[0]],
    [bank.feeVault, deriveFeeVaultAuthority(pid, bankPk)[0]],
  ];
  for (const [vault] of vaults) {
    const { amount } = (await connection.getTokenAccountBalance(vault)).value;
    if (amount !== "0") {
      throw new Error(`bank ${bankPk}: vault ${vault} still holds ${amount}; empty it first`);
    }
  }
  return [
    { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ...vaults.flatMap(([vault, authority]) => [
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: false, isWritable: false },
    ]),
  ];
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
  });
}
