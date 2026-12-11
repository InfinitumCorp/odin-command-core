# Security: encryption at rest (inf512-v1)

**There is no "AES-512".** inf512-v1 here means *512-bit key material*: a 512-bit master key,
AES-256-GCM, AES-256-XTS (which consumes a 512-bit key as two 256-bit halves), HKDF-SHA-512 and
HMAC-SHA-512. The envelope is frozen; the reference implementation is vendored unmodified in
`third_party/inf512-v1/` (upstream commit recorded in `third_party/UPSTREAM.md`).

## What is covered

| Data | File | How |
|---|---|---|
| Journal records (every state-changing command, incl. hidden truth) | `.odin/state/journal.jsonl`, archive journals | AES-256-GCM, one envelope per record |
| Snapshot (full state as of record *n*) | `.odin/state/snapshot.json` | AES-256-GCM |
| Operator registry (roles, public keys, scrypt enrollment hashes) | `.odin/operators.json` | XTS+HMAC (GCM when < 16 bytes) |
| Firmament node identity (the node's **private** ECDSA key) | `.odin/node.json` | XTS+HMAC |
| Replica's pinned operator registry (trust root copy) | `.odin/state/registry.json` | XTS+HMAC |

Every journal record's HKDF info string binds its sequence number
(`info = "inf512-v1|odin-command-core|journal|record-<n>"`), so envelopes cannot be swapped
between positions. Snapshots bind a fixed id (`snapshot`) — integrity of the reconstructed
ledger is additionally enforced by the hash-chain verification that runs on every start-up and
refuses to start on a broken chain.

## Master key

- 64 random bytes (`randomMaster()` from the vendored library), **one per deployment**.
- Supplied by the operator; **never committed**:
  - `INF512_MASTER_KEY` — hex or base64 of exactly 64 bytes, or
  - `INF512_MASTER_KEY_FILE` — a file (e.g. a mounted secret) holding either encoding; it is read trimmed, and misconfiguration fails loudly rather than silently falling back to plaintext while encrypted data is present.
- Generate with `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`.
- Rotation: re-seal by closing the scenario(s) you keep, setting the new key, and letting the
  server rewrite snapshot + journal on start-up/replay — then archive. There is no online
  re-encryption; scenarios archived under an old key stay readable only while that key is
  configured (deployments that need historical rotation should keep old keys available or
  re-archive them).
- A browser never needs the key: consoles receive views over SSE; only server-side stores are
  encrypted.

## Behaviour without a key / migration

- No key configured → byte-for-byte previous behaviour: everything written plaintext, with a
  single `[inf512] no master key configured …` warning per process. Nothing else changes.
- Mixed histories open fine: `openJson`/`openFile` inspect the header and accept both INF5
  envelopes and plaintext left from a no-key era (migration on read). Writes always use
  whichever mode the current configuration implies.
- Encrypted data with no key configured now → loud error (wrong data would be worse than none).

## Deliberately NOT covered

- **Transport/TLS**: node-to-node and console traffic is not encrypted by this layer (replication
  already relies on TLS + request signatures; unchanged).
- **Searchable/indexed fields**: nothing indexes decrypted content; but also nothing here makes
  queries leak-free — ledger metadata (entry kinds, actor ids, timestamps inside sealed records)
  is not independently hidden beyond the envelope.
- **Third-party internals**: Vite build output in `dist/`, TPM/OS key stores, SQLite/node_modules,
  sample feeds, eval results.
- Public-by-design files stay plaintext on purpose: `peers.json` (public keys and URLs, copied
  between hosts by hand), `LOCK`, election term file, `seal.json`, `checkpoints.jsonl`,
  `alarms.jsonl` and `ALARM.json` (signed evidence meant to be portable proof).
- **Sessions** remain in server memory (unchanged); browser-held device keys are out of scope.
- Per-envelope MAC does not stop an attacker with write access replacing a whole older-but-valid
  journal file with another. Record-position binding in the info string mitigates within-file
  swaps; full rollback detection across files rests on Firmament sealing and replica cross-checks,
  which were already the design. Keep OS-level ACLs on `.odin/` (see README limits).

## Verifying

```
npm test          # src/server/atRest.test.ts: KAT against third_party vectors, round-trips through
                  # CommandServer journal/snapshot replay, OperatorStore, nodeIdentity, tamper/wrong-key/
                  # wrong-info, plaintext migration, no-key fallback warning parity
npm run build     # typecheck includes the vendored sources
```

Not FIPS validated.
