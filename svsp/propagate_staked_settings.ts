import {
  AccountMeta,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { commonSetup } from "../lib/common-setup";
import { deriveStakedSettings } from "../scripts/common/pdas";

type Config = {
  PROGRAM_ID: string;
  GROUP: PublicKey;
  BANK_KEYS: PublicKey[];
  ORACLE?: PublicKey;
};

const config: Config = {
  PROGRAM_ID: "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA",
  GROUP: new PublicKey("4qp6Fx6tnZkY5Wropq9wUYgtFxXKwE6viZxFHg3rdAG8"),
  // The main group's staked banks still on the pre-onramp flags (8g5qG6… already propagated)
  BANK_KEYS: [
    new PublicKey("2hs1pHAzDWGqnn1d8VQkc8bZRfQ45grYvzfau8dnWFUk"),
    new PublicKey("37tiA2NTF6YCt85XzCidPo9ZVpuqkkmfVJCYQ5Yx5Uhs"),
    new PublicKey("3DGvNzGY1QiabuUiuC8HwTZ58eZK6YtLknsvXksWzQap"),
    new PublicKey("3UrMZ26NRKu2y6c2dPE7gZVHwEmhpwKLcWACg3tjCVEt"),
    new PublicKey("3VCkXWAmE5DSwYRpqGFnkUz7vvD2RKbhFvrhzLuE8msu"),
    new PublicKey("3zk6EmXANYQK12bwy9dySRAM4cT2vT5cDcAB79j8G33B"),
    new PublicKey("5CBocarwfJeWGNozGemWktRYSz6kPikRPdfH8ZHSFrsg"),
    new PublicKey("5q1wJkGqqRh6mSBtjG8sfjBsgJSGdA2QoXTWv4UQbHGk"),
    new PublicKey("62KsgJK5e1WM1uJ3KDgVdizHqLYfbMthNZLnJQRRJKRG"),
    new PublicKey("6wjAwhnxTMEzHk8NNHVXgkx1jSrb6TX1bC17j3S56FfB"),
    new PublicKey("75UmeEMdqVnGn3JHx8yVZEn7viybJ73XYSjhYCYfyhp2"),
    new PublicKey("7BHHMWw3P1AyebLhX9A8wnDeeGy8jgFXqqHuEZt7BVmW"),
    new PublicKey("7jDJDLjjPZG3M2C8XAEJxDbvHz1e9c7zWzGX4itnKicR"),
    new PublicKey("8F4DsU3NMFunUxBZkWrpYR8zwhAfoAt7QuiEPMtyhWvX"),
    new PublicKey("9QWUatjtJtc98yts4ufWnmNeaWQRmaaLjFwbK3iMdS47"),
    new PublicKey("9dZiyG51FBR4BWpAs69XbDpr7GfVAEB1ZB89v38maV36"),
    new PublicKey("9ivswG37QpCUmkPkLMpRZT7PMyP64V9dDpZdteM254ec"),
    new PublicKey("A5e7UTE3g11ZfKgftqRCvxAgcDuFGyeDjMka96zJWSWe"),
    new PublicKey("BuCckNm1djpp3vZVhvh1CrrniirY6sr2hwUmeP5kTcGz"),
    new PublicKey("C96do7nkEaaFjHq8jHzPpyPTdJSea5xEGwxDzDSepCzf"),
    new PublicKey("E5hZu5QQ1pRmGvyS4JHGXVQwzdUPaYM4yEiNKr64YzyG"),
    new PublicKey("EPh2abWP8DusPH8myWnECAAeQUZgAz927aMbmwXt3eRY"),
    new PublicKey("FZaHyfg9hmNMKpfUJ474wNKPaPdXMpnJouasKnndECiZ"),
    new PublicKey("G46aHuakgStymbE2WsLbja61mH5UXBPdSdpwf6Ci3saG"),
    new PublicKey("J9tksvZEDSwtNtZ6yxYjWDDkzhPbwDMnihU61NkFG9FE"),
  ],
  // only required if changing the oracle, otherwise leave as undefined...
  // ORACLE: new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"),
  ORACLE: undefined,
};

const BANKS_PER_TX = 10;

async function main() {
  const user = commonSetup(
    true,
    config.PROGRAM_ID,
    "/.config/deleverager/id.json",
    undefined,
  );
  const program = user.program;
  const connection = user.connection;

  let [stakedSettings] = deriveStakedSettings(program.programId, config.GROUP);
  let remainingAccounts: AccountMeta[] = [];
  if (config.ORACLE) {
    console.log("updating oracle to: " + config.ORACLE);
    const oracleMeta: AccountMeta = {
      pubkey: config.ORACLE,
      isSigner: false,
      isWritable: false,
    };
    remainingAccounts.push(oracleMeta);
  }
  // Each ix carries its own bank, so ~20+ banks overflow one tx; send them in batches.
  for (let start = 0; start < config.BANK_KEYS.length; start += BANKS_PER_TX) {
    const transaction = new Transaction();
    for (const bankKey of config.BANK_KEYS.slice(start, start + BANKS_PER_TX)) {
      const ix = await program.methods
        .propagateStakedSettings()
        .accounts({
          stakedSettings,
          bank: bankKey,
        })
        .remainingAccounts(remainingAccounts)
        .instruction();

      transaction.add(ix);
    }

    try {
      const signature = await sendAndConfirmTransaction(connection, transaction, [
        user.wallet.payer,
      ]);
      console.log("Transaction signature:", signature);
    } catch (error) {
      console.error("Transaction failed:", error);
    }
  }
}

main().catch((err) => {
  console.error(err);
});
