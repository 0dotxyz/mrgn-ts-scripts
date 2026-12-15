/**
 * Minimal encoder for v1 transactions (SIMD-0385, feature txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL).
 * @solana/web3.js 1.x only knows legacy/v0, so this builds the wire bytes by hand, mirroring
 * solana-message 4.4 `v1::Message` and solana-transaction `VersionedTransaction`.
 *
 * Message:  0x81 | header[3] | config_mask u32 | blockhash[32] | n_ix u8 | n_keys u8 | keys[32*n]
 *           | config values (in mask-bit order) | per ix: program_idx u8, n_accts u8, data_len u16
 *           | per ix: account idx[] ++ data[]
 * Tx:       message ++ signatures[64 * num_required_signatures]  (no length prefix)
 *
 * Limits: 4096 bytes, 64 static keys (no lookup tables), 64 instructions, 12 signatures.
 * Compute budget lives in the config, NOT in ComputeBudget instructions. The runtime reads an
 * unset compute_unit_limit / loaded_accounts_data_size_limit as 0, so always set both.
 * priority_fee is a flat lamport amount (on top of 5000 per signature).
 */
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

export const V1_PREFIX = 0x81;
export const V1_MAX_TX_BYTES = 4096;
export const V1_MAX_KEYS = 64;
export const V1_MAX_INSTRUCTIONS = 64;
/** MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES (64 MiB). */
export const V1_MAX_LOADED_DATA = 64 * 1024 * 1024;
export const V1_MAX_COMPUTE_UNITS = 1_400_000;

export type V1Config = {
  priorityFeeLamports?: number;
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
  heapSize?: number;
};

export type CompiledV1 = {
  message: Uint8Array;
  /** Signer pubkeys in signature order (payer first). */
  signers: PublicKey[];
  numKeys: number;
  /** Bytes of the signed tx (message + signatures). */
  txSize: number;
};

/** Compile instructions into a v1 message. Throws if it breaks a v1 limit. */
export function compileV1(
  payer: PublicKey,
  instructions: TransactionInstruction[],
  blockhash: string,
  config: V1Config,
): CompiledV1 {
  type Meta = { key: string; signer: boolean; writable: boolean };
  const metas = new Map<string, Meta>();
  const add = (key: PublicKey, signer: boolean, writable: boolean) => {
    const k = key.toBase58();
    const m = metas.get(k);
    if (m) {
      m.signer ||= signer;
      m.writable ||= writable;
    } else metas.set(k, { key: k, signer, writable });
  };
  add(payer, true, true);
  for (const ix of instructions) {
    for (const a of ix.keys) add(a.pubkey, a.isSigner, a.isWritable);
    add(ix.programId, false, false);
  }
  const payerKey = payer.toBase58();
  const rest = [...metas.values()].filter((m) => m.key !== payerKey);
  const group = (s: boolean, w: boolean) => rest.filter((m) => m.signer === s && m.writable === w);
  const ordered = [metas.get(payerKey)!, ...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];

  const numSigners = 1 + group(true, true).length + group(true, false).length;
  const numReadonlySigned = group(true, false).length;
  const numReadonlyUnsigned = group(false, false).length;
  if (ordered.length > V1_MAX_KEYS) throw new Error(`v1: ${ordered.length} keys > ${V1_MAX_KEYS}`);
  if (instructions.length > V1_MAX_INSTRUCTIONS) throw new Error(`v1: ${instructions.length} ixs > ${V1_MAX_INSTRUCTIONS}`);
  if (numSigners > 12) throw new Error(`v1: ${numSigners} signers > 12`);

  const index = new Map(ordered.map((m, i) => [m.key, i]));
  const parts: Buffer[] = [];
  const u8 = (n: number) => Buffer.from([n]);
  const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

  let mask = 0;
  const values: Buffer[] = [];
  if (config.priorityFeeLamports !== undefined) { mask |= 0b11; values.push(u64(config.priorityFeeLamports)); }
  mask |= 0b100; values.push(u32(config.computeUnitLimit));
  mask |= 0b1000; values.push(u32(config.loadedAccountsDataSizeLimit));
  if (config.heapSize !== undefined) { mask |= 0b10000; values.push(u32(config.heapSize)); }

  parts.push(u8(V1_PREFIX), Buffer.from([numSigners, numReadonlySigned, numReadonlyUnsigned]), u32(mask));
  parts.push(Buffer.from(bs58.decode(blockhash)));
  parts.push(u8(instructions.length), u8(ordered.length));
  for (const m of ordered) parts.push(new PublicKey(m.key).toBuffer());
  parts.push(...values);
  for (const ix of instructions) {
    if (ix.keys.length > 255) throw new Error("v1: instruction has > 255 accounts");
    parts.push(u8(index.get(ix.programId.toBase58())!), u8(ix.keys.length), u16(ix.data.length));
  }
  for (const ix of instructions) {
    parts.push(Buffer.from(ix.keys.map((a) => index.get(a.pubkey.toBase58())!)), Buffer.from(ix.data));
  }
  const message = new Uint8Array(Buffer.concat(parts));
  const txSize = message.length + 64 * numSigners;
  if (txSize > V1_MAX_TX_BYTES) throw new Error(`v1: tx ${txSize} bytes > ${V1_MAX_TX_BYTES}`);
  return {
    message,
    signers: ordered.slice(0, numSigners).map((m) => new PublicKey(m.key)),
    numKeys: ordered.length,
    txSize,
  };
}

/** Attach signatures. Signers not in `keypairs` get a zero signature (fine for sigVerify:false sims). */
export function signV1(compiled: CompiledV1, keypairs: Keypair[]): { bytes: Uint8Array; signature: string } {
  const sigs = compiled.signers.map((pk) => {
    const kp = keypairs.find((k) => k.publicKey.equals(pk));
    return kp ? nacl.sign.detached(compiled.message, kp.secretKey) : new Uint8Array(64);
  });
  const bytes = new Uint8Array(Buffer.concat([Buffer.from(compiled.message), ...sigs.map((s) => Buffer.from(s))]));
  return { bytes, signature: bs58.encode(sigs[0]) };
}

/** Raw-RPC simulate (web3.js can't serialize v1). */
export async function simulateV1(
  rpcUrl: string,
  bytes: Uint8Array,
  opts: { sigVerify?: boolean; replaceRecentBlockhash?: boolean } = {},
): Promise<{ err: any; logs: string[] | null; unitsConsumed?: number }> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "simulateTransaction",
      params: [
        Buffer.from(bytes).toString("base64"),
        {
          encoding: "base64",
          commitment: "confirmed",
          sigVerify: opts.sigVerify ?? false,
          replaceRecentBlockhash: opts.replaceRecentBlockhash ?? true,
        },
      ],
    }),
  });
  const body: any = await res.json();
  if (body.error) throw new Error(`simulateTransaction: ${JSON.stringify(body.error)}`);
  return body.result.value;
}

/** Raw-RPC send. Returns the signature reported by the node. */
export async function sendV1(rpcUrl: string, bytes: Uint8Array, opts: { skipPreflight?: boolean; maxRetries?: number } = {}): Promise<string> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "sendTransaction",
      params: [
        Buffer.from(bytes).toString("base64"),
        { encoding: "base64", skipPreflight: opts.skipPreflight ?? true, maxRetries: opts.maxRetries ?? 3, preflightCommitment: "confirmed" },
      ],
    }),
  });
  const body: any = await res.json();
  if (body.error) throw new Error(`sendTransaction: ${JSON.stringify(body.error)}`);
  return body.result;
}
