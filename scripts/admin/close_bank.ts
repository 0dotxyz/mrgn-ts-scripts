import {
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { bs58 } from "@coral-xyz/anchor/dist/cjs/utils/bytes";
import { commonSetup } from "../../lib/common-setup";

const sendTx = false;

type Config = {
  PROGRAM_ID: string;
  BANKS: PublicKey[];
  FORCE?: boolean;
  MULTISIG?: PublicKey;
  LUT?: PublicKey;
};

const config: Config = {
  PROGRAM_ID: "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA",
  BANKS: [
    // "<bank pubkey>", // NAME
  ].map((b) => new PublicKey(b)),
  FORCE: true,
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

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
  });
}
