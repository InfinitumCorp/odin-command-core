// Encryption at rest for ODIN°'s persisted state (inf512-v1: 512-bit key material).
//
// What is encrypted:
//   - journal records and snapshots (the full core state, including the hidden truth) via
//     AES-256-GCM, one envelope per record;
//   - whole-file secrets (operator registry, Firmament node private key, replica's pinned
//     registry) via AES-256-XTS with an HMAC-SHA-512 cover, one envelope per file.
//
// The master key never lands on disk here. It comes from INF512_MASTER_KEY (64 bytes as
// hex or base64) or INF512_MASTER_KEY_FILE (a file holding the same encoding, trimmed);
// see masterKey(). With no key configured everything behaves exactly as before — plaintext,
// with a single logged warning at first use.
//
// A record's ledger sequence number is bound into the HKDF info string, so envelopes cannot
// be swapped between positions in the journal. The repo also keeps a hash-chained,
// signature-audited ledger and replica checks over this layer; tamper detection is defence in
// depth, not the only line. See SECURITY-ENCRYPTION.md in the repo root for honest limits.

import { readFileSync } from "node:fs";
import * as inf5 from "../../third_party/inf512-v1/src/index.js";

export const PRODUCT = "odin-command-core";
export const MASTER_KEY_ENV = "INF512_MASTER_KEY";
export const MASTER_KEY_FILE_ENV = "INF512_MASTER_KEY_FILE";

export { inf5 };

let warned = false;

/** One warning total, not one per record. */
export function warnNoMasterKey(what: string) {
  if (warned) return;
  warned = true;
  console.warn(
    `[inf512] no master key configured (${MASTER_KEY_ENV} or ${MASTER_KEY_FILE_ENV}); ` +
      `${what} is stored in plaintext. Set a 64-byte key (hex or base64) to encrypt at rest.`,
  );
}

/** A test hook only: makes the next warnNoMasterKey log again. */
export function resetKeyWarning() {
  warned = false;
}

/**
 * The deployment's master key, or undefined when nothing is configured (plaintext fallback).
 * 64 random bytes (`inf5.randomMaster()`), one per deployment, supplied by the operator.
 */
export function masterKey(): Uint8Array | undefined {
  const raw = process.env[MASTER_KEY_ENV];
  const file = process.env[MASTER_KEY_FILE_ENV];
  let s: string | undefined;
  if (raw && raw.trim()) {
    s = raw;
  } else if (file && file.trim()) {
    try {
      s = readFileSync(file.trim(), "utf8");
    } catch (e) {
      throw new Error(`cannot read ${MASTER_KEY_FILE_ENV}=${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    return undefined;
  }
  return decodeMasterKey(s);
}

/** Parse hex or base64 into exactly 64 bytes. Exported so misconfiguration fails loudly in tests too. */
export function decodeMasterKey(s: string): Uint8Array {
  const v = s.trim();
  const hex = /^[0-9a-fA-F]+$/.test(v) ? Buffer.from(v, "hex") : null;
  if (hex && hex.length === inf5.MASTER_LEN) return new Uint8Array(hex);
  let b64: Buffer | null = null;
  try {
    b64 = Buffer.from(v, "base64");
  } catch {
    /* fall through */
  }
  if (b64 && b64.length === inf5.MASTER_LEN) return new Uint8Array(b64);
  throw new Error(`master key must decode to exactly ${inf5.MASTER_LEN} bytes from hex or base64`);
}

/** info binds product, purpose and the record/sequence id into every derived subkey. */
const infoFor = (purpose: string, id: string) => inf5.infoString(PRODUCT, purpose, id);

/**
 * Seal one JSON value for the journal/snapshot stores. GCM: fresh salt+nonce per envelope.
 * When no master key is configured the value is returned verbatim (plaintext fallback).
 */
export function sealJson(value: unknown, purpose: string, id: string): string {
  const key = masterKey();
  const pt = Buffer.from(JSON.stringify(value), "utf8");
  if (!key) {
    warnNoMasterKey(`${purpose} data`);
    return pt.toString("utf8");
  }
  return Buffer.from(inf5.sealGcm(key, infoFor(purpose, id), pt)).toString("base64");
}

const isInf5Envelope = (b: Buffer) => b.subarray(0, 4).toString("latin1") === "INF5";

/**
 * Inverse of sealJson. Opens inf512-v1 envelopes; tolerates plaintext left behind by a run
 * without a key (migration on read). Refuses loudly when data is encrypted but no key is
 * configured now — silently returning wrong data would corrupt replay.
 */
export function openJson<T>(text: string, purpose: string, id: string): T {
  const key = masterKey();
  let env: Buffer;
  try {
    env = Buffer.from(text, "base64");
  } catch {
    env = Buffer.alloc(0);
  }
  if (isInf5Envelope(env)) {
    if (!key) throw new Error(`${purpose}: stored encrypted but ${MASTER_KEY_ENV}/${MASTER_KEY_FILE_ENV} is not configured`);
    return JSON.parse(Buffer.from(inf5.openGcm(key, infoFor(purpose, id), env)).toString("utf8")) as T;
  }
  if (!key) warnNoMasterKey(`${purpose} data`);
  // Not an envelope: plaintext from a no-key era (or from the fall-back path).
  return JSON.parse(text) as T;
}

/**
 * Encrypt a file body for whole-file stores. XTS+HMAC needs >= 16 bytes of plaintext; tiny
 * values go out as GCM instead. Both are inf512-v1 envelopes and open by header inspection.
 */
function unpadFromXts(pt: Uint8Array): Uint8Array {
  return pt;
}

/**
 * Whole-file sealing (registry, node key, pinned registry). Fixed tweak 0 is correct for a
 * one-file-per-store layout; record-id binding lives in the info string instead.
 */
export function sealFile(value: unknown, purpose: string): string {
  const key = masterKey();
  const json = new TextEncoder().encode(JSON.stringify(value));
  if (!key) {
    warnNoMasterKey(`${purpose} files`);
    return Buffer.from(json).toString("utf8");
  }
  const tweak = inf5.tweakFromSector(0n);
  const info = infoFor(purpose, "store-file");
  const env =
    json.length >= inf5.XTS_MIN_LEN
      ? inf5.sealXts(key, info, json, tweak)
      : inf5.sealGcm(key, info, json);
  return Buffer.from(env).toString("base64");
}

/** Inverse of sealFile; opens XTS or GCM envelopes, and plaintext written before a key existed. */
export function openFile<T>(body: string, purpose: string): T {
  const key = masterKey();
  const text = body.replace(/\r?\n$/, "");
  const env = text.startsWith("{") || text.startsWith("[") ? undefined : new Uint8Array(Buffer.from(text, "base64"));
  if (env && isInf5Envelope(Buffer.from(env))) {
    if (!key) throw new Error(`${purpose}: stored encrypted but ${MASTER_KEY_ENV}/${MASTER_KEY_FILE_ENV} is not configured`);
    try {
      inf5.parseHeader(env);
    } catch {
      // Not actually an envelope (e.g. a plain JSON object that happened to be base64-shaped);
      // base64 round-trip below would be wrong only for values that were never sealed.
      return JSON.parse(Buffer.from(env).toString("utf8")) as T;
    }
    const info = infoFor(purpose, "store-file");
    const opened = env[5] === inf5.ALG_XTS ? inf5.openXts(key, info, env) : inf5.openGcm(key, info, env);
    return JSON.parse(new TextDecoder().decode(unpadFromXts(opened))) as T;
  }
  if (!key) warnNoMasterKey(`${purpose} files`);
  // Plaintext from a no-key era (migration on read).
  return JSON.parse(text) as T;
}
