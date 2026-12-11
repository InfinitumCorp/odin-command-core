// Node 24 added crypto.argon2Sync; this repo pins @types/node 22, which lacks it.
// The runtime here is Node >= 24.7 (see third_party/inf512-v1/README.md), so the function
// exists — this only teaches TypeScript about it for the vendored inf512-v1 sources.
import "node:crypto";

declare module "node:crypto" {
  interface Argon2Options {
    message: Uint8Array;
    nonce: Uint8Array;
    /** Optional secret (pepper) input. */
    secret?: Uint8Array;
    /** Optional associated data. */
    associatedData?: Uint8Array;
    parallelism?: number;
    tagLength?: number;
    /** Memory in KiB. */
    memory?: number;
    passes?: number;
    version?: number;
  }
  function argon2Sync(algorithm: "argon2id" | "argon2i" | "argon2d", options: Argon2Options): Buffer;
}
