import { PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { commonSetup } from "../../lib/common-setup";

/**
 * If true, send the tx. If false, only simulate it (nothing is sent).
 */
const sendTx = true;

const ORACLE_SETUP_JUPLEND_PYTH_PULL = 15;

const config = {
  PROGRAM_ID: "stag8sTKds2h4KzjUw3zKTsxbqvT4XKHdaR9X9E6Rct",
  /** Governance admin of the e2e group (KiVS). */
  WALLET_PATH: "/.config/deleverager/id.json",
  /** The e2e group's ScopeJuplend USDT bank, held by liquidatee GioZSD… */
  BANK: new PublicKey("9TuSSbmNz3tUqSXJBmZWSmPDTNco1bzuWdW15WfUvSVw"),
  /** USDT/USD push feed: shard-0 PDA of pyt2F414… for feed 0x2b89b9dc…, owner rec2HHDD… */
  ORACLE: new PublicKey("3XBYLaF9wisQLaCxTgchH6xeNJGchwDauGpot1GcRMZV"),
  ORACLE_MAX_AGE: 1200,
};

/**
 * Switches the e2e ScopeJuplend USDT bank to JuplendPythPull, so the staging p0-monitor can price
 * it: the monitor only accepts a JupLend exchange rate refreshed in the same second for
 * ScopeJuplend, but not for JuplendPythPull. One tx, signed by the governance admin:
 * `lending_pool_configure_bank_oracle` (the lending stays as oracle_keys[1]) and
 * `lending_pool_configure_bank_gov` (oracle max age 1200s, as on the USDS leg).
 */
async function main() {
  const user = commonSetup(true, config.PROGRAM_ID, config.WALLET_PATH);
  const program = user.program;
  const connection = user.connection;

  const bank: any = await program.account.bank.fetch(config.BANK);
  const group: any = await program.account.marginfiGroup.fetch(bank.group);
  const governanceAdmin: PublicKey = group.governanceAdmin;
  const lending: PublicKey = bank.config.oracleKeys[1];
  console.log("bank:", config.BANK.toBase58(), "setup now:", JSON.stringify(bank.config.oracleSetup));
  console.log("lending (oracle_keys[1], kept):", lending.toBase58());
  console.log("governance admin:", governanceAdmin.toBase58());
  if (!governanceAdmin.equals(user.wallet.publicKey)) {
    throw new Error(`the signer ${user.wallet.publicKey} is not the governance admin`);
  }

  const transaction = new Transaction();
  transaction.add(
    await program.methods
      .lendingPoolConfigureBankOracle(ORACLE_SETUP_JUPLEND_PYTH_PULL, config.ORACLE)
      .accountsPartial({ governanceAdmin, bank: config.BANK })
      .remainingAccounts(
        [config.ORACLE, lending].map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
      )
      .instruction(),
    await program.methods
      .lendingPoolConfigureBankGov({
        assetWeightInit: null,
        assetWeightMaint: null,
        liabilityWeightInit: null,
        liabilityWeightMaint: null,
        operationalState: null,
        riskTier: null,
        assetTag: null,
        oracleMaxConfidence: null,
        oracleMaxAge: config.ORACLE_MAX_AGE,
        tokenlessRepaymentsAllowed: null,
        freezeSettings: null,
      } as any)
      .accountsPartial({ bank: config.BANK, governanceAdmin })
      .instruction(),
  );

  if (sendTx) {
    try {
      const signature = await sendAndConfirmTransaction(connection, transaction, [
        user.wallet.payer,
      ]);
      console.log("Transaction signature:", signature);
    } catch (error) {
      console.error("Transaction failed:", error);
    }
  } else {
    transaction.feePayer = user.wallet.publicKey;
    transaction.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    const sim = await connection.simulateTransaction(transaction);
    console.log(sim.value.err ? "Simulation FAILED:" : "Simulation OK:", sim.value.err ?? "");
    (sim.value.logs ?? []).forEach((l) => console.log("  " + l));
  }
}

main().catch((err) => {
  console.error(err);
});
