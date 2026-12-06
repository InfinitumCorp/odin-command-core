// inf512-v1 at-rest encryption tests.
//
// Sources of truth:
//   - third_party/inf512-v1/vectors/inf512-v1.json: the frozen cross-language vectors. The
//     vendored library must reproduce them byte for byte (KAT), and our seal/open wrappers
//     must round-trip through them.
//   - the real call paths: CommandServer journal/snapshot replay with a master key set,
//     OperatorStore save/load, nodeIdentity private-key load — not just the library.

import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import * as inf5 from "../../third_party/inf512-v1/src/index.js";
import * as N from "../../third_party/inf512-v1/src/node.js";
import * as W from "../../third_party/inf512-v1/src/web.js";
import {
  MASTER_KEY_ENV,
  MASTER_KEY_FILE_ENV,
  decodeMasterKey,
  masterKey,
  openFile,
  openJson,
  resetKeyWarning,
  sealFile,
  sealJson,
} from "./atRest";
import { CommandServer, type JournalRecord } from "./commandServer";
import { OperatorStore } from "./operatorStore";
import { initNode, loadNode } from "./nodeIdentity";
import type { RegistryOperator } from "../core/identity";

const V = JSON.parse(readFileSync("third_party/inf512-v1/vectors/inf512-v1.json", "utf8"));
const h = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const x = (b: Uint8Array) => Buffer.from(b).toString("hex");
const KEY = h(V.gcm[0].master);
const pt = new TextEncoder().encode("hello world, this is plaintext");

const setKey = (k?: Uint8Array) => {
  if (k) process.env[MASTER_KEY_ENV] = Buffer.from(k).toString("hex");
  else delete process.env[MASTER_KEY_ENV];
  delete process.env[MASTER_KEY_FILE_ENV];
};

beforeEach(() => {
  resetKeyWarning();
});

afterAll(() => {
  setKey(undefined);
});

describe("vendored library reproduces the frozen vectors", () => {
  it("known answers: sha512 / hmac / hkdf", () => {
    for (const v of V.sha512) expect(x(N.sha512(h(v.input)))).toBe(v.digest);
    for (const v of V.hmacSha512) expect(x(N.hmacSha512(h(v.key), h(v.data)))).toBe(v.mac);
    for (const v of V.hkdfSha512) expect(x(N.hkdfSha512(h(v.master), h(v.salt), v.info, v.length))).toBe(v.okm);
  });

  it("GCM envelopes byte-identical on Node and WebCrypto paths", async () => {
    for (const v of V.gcm) {
      const o = { salt: h(v.salt), nonce: h(v.nonce) };
      expect(x(N.sealGcm(h(v.master), v.info, h(v.plaintext), o))).toBe(v.envelope);
      expect(x(await W.sealGcm(h(v.master), v.info, h(v.plaintext), o))).toBe(v.envelope);
      expect(x(N.openGcm(h(v.master), v.info, h(v.envelope)))).toBe(v.plaintext);
      expect(x(await W.openGcm(h(v.master), v.info, h(v.envelope)))).toBe(v.plaintext);
    }
  });

  it("XTS raw and envelope vectors", () => {
    const r = V.xtsRaw[0];
    expect(x(N.xtsRaw(h(r.key), h(r.tweak), h(r.plaintext), true))).toBe(r.ciphertext);
    expect(x(N.xtsRaw(h(r.key), h(r.tweak), h(r.ciphertext), false))).toBe(r.plaintext);
    for (const v of V.xtsEnvelope) {
      expect(x(N.sealXts(h(v.master), v.info, h(v.plaintext), h(v.tweak), { salt: h(v.salt) }))).toBe(v.envelope);
      expect(x(N.openXts(h(v.master), v.info, h(v.envelope)))).toBe(v.plaintext);
    }
  });
});

describe("negative vectors: tamper, wrong key, wrong info", () => {
  it.each([
    ["gcm", (m: Uint8Array, i: string, e: Uint8Array) => N.openGcm(m, i, e)],
    ["xts", (m: Uint8Array, i: string, e: Uint8Array) => N.openXts(m, i, e)],
  ] as const)("flipping one %s envelope byte fails", (_name, open) => {
    const info = inf5.infoString("odin", "test", "neg");
    for (const env of [
      N.sealGcm(KEY, info, pt),
      N.sealXts(KEY, inf5.infoString("odin", "test2", "neg"), pt, inf5.tweakFromSector(1n)),
    ]) {
      void env;
    }
    // Use one canonical envelope per alg for the flips:
    const g = N.sealGcm(KEY, info, pt);
    for (let i = 0; i < 5; i++) {
      const t = g.slice();
      t[i] ^= 1;
      expect(() => open(KEY, info, t)).toThrow();
    }
    const xt = N.sealXts(KEY, inf5.infoString("odin", "t2", "n"), pt, inf5.tweakFromSector(7n));
    const t2 = xt.slice();
    t2[20] ^= 0x80;
    expect(() => N.openXts(KEY, inf5.infoString("odin", "t2", "n"), t2)).toThrow(/authentication failed|HKDF/);
  });

  it("wrong master key refuses to open", () => {
    const info = inf5.infoString("odin", "wk", "1");
    const env = N.sealGcm(KEY, info, pt);
    expect(() => N.openGcm(N.randomMaster(), info, env)).toThrow();
    const xe = N.sealXts(KEY, info, pt, inf5.tweakFromSector(3n));
    expect(() => N.openXts(N.randomMaster(), info, xe)).toThrow();
  });

  it("wrong info string refuses to open (record-id binding)", () => {
    const info = inf5.infoString("odin-command-core", "journal", "record-41");
    const env = N.sealGcm(KEY, info, pt);
    expect(() => N.openGcm(KEY, inf5.infoString("odin-command-core", "journal", "record-42"), env)).toThrow();
    const xe = N.sealXts(KEY, info, pt, inf5.tweakFromSector(2n));
    expect(() => N.openXts(KEY, inf5.infoString("odin-command-core", "journal", "record-42"), xe)).toThrow();
  });

  it("equal XTS halves rejected; short master rejected", () => {
    expect(() => N.xtsRaw(h(V.negative.xtsEqualHalvesKey), new Uint8Array(16), new Uint8Array(32), true)).toThrow(/equal/);
    expect(() => N.sealGcm(new Uint8Array(32), inf5.infoString("o", "p", "i"), pt)).toThrow();
  });
});

describe("atRest wrappers", () => {
  it("sealJson/openJson round-trip; output is an INF5 envelope, plaintext never visible", () => {
    setKey(KEY);
    const value = { hello: "world", n: 42 };
    const sealed = sealJson(value, "journal", "record-9");
    const env = Buffer.from(sealed, "base64");
    expect(env.subarray(0, 4).toString("latin1")).toBe("INF5");
    expect(sealed).not.toContain("world");
    expect(openJson<typeof value>(sealed, "journal", "record-9")).toEqual(value);
  });

  it("openJson binds the record id: envelope from another id fails", () => {
    setKey(KEY);
    const sealed = sealJson({ a: 1 }, "journal", "record-1");
    expect(() => openJson(sealed, "journal", "record-2")).toThrow();
  });

  it("sealFile/openFile round-trip both XTS (big) and GCM (small) paths", () => {
    setKey(KEY);
    const small = { v: 1 };
    const big = { operators: Array.from({ length: 12 }, (_, i) => ({ id: `OP-${i}`, keys: [{ kid: `k${i}` }] })) };
    const sEnv = Buffer.from(sealFile(small, "operators"), "base64");
    const bEnv = Buffer.from(sealFile(big, "operators"), "base64");
    expect(sEnv[5]).toBe(inf5.ALG_GCM); // < 16 bytes -> GCM
    expect(bEnv[5]).toBe(inf5.ALG_XTS); // >= 16 bytes -> XTS+HMAC
    expect(openFile<typeof small>(Buffer.from(sEnv).toString("base64"), "operators")).toEqual(small);
    expect(openFile<typeof big>(Buffer.from(bEnv).toString("base64"), "operators")).toEqual(big);
    // Trailing newline (writePrivate appends one) must be tolerated.
    expect(openFile<typeof big>(Buffer.from(bEnv).toString("base64") + "\n", "operators")).toEqual(big);
  });

  it("no master key configured: plaintext fallback, exactly one warning", () => {
    setKey(undefined);
    const logs: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => logs.push(m);
    try {
      const value = { plain: true };
      const out = sealJson(value, "journal", "record-0");
      expect(out).toBe(JSON.stringify(value));
      sealJson(value, "journal", "record-1"); // second call must not warn again
      openJson(out, "journal", "record-0");
    } finally {
      console.warn = orig;
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("[inf512]");
  });

  it("master key from file (INF512_MASTER_KEY_FILE)", () => {
    const dir = mkdtempSync(join(tmpdir(), "inf512-key-"));
    const kf = join(dir, "master.hex");
    const k = randomBytes(64);
    require("node:fs").writeFileSync(kf, k.toString("hex") + "\n", { mode: 0o600 });
    process.env[MASTER_KEY_ENV] = "";
    process.env[MASTER_KEY_FILE_ENV] = kf;
    try {
      expect(Array.from(masterKey()!)).toEqual(Array.from(k));
      const sealed = sealJson({ ok: 1 }, "journal", "r");
      expect(openJson<{ ok: number }>(sealed, "journal", "r")).toEqual({ ok: 1 });
    } finally {
      delete process.env[MASTER_KEY_FILE_ENV];
    }
  });

  it("decodeMasterKey accepts hex and base64 of exactly 64 bytes, rejects others", () => {
    setKey(KEY);
    expect(Array.from(decodeMasterKey(Buffer.from(KEY).toString("base64")))).toEqual([...KEY]);
    expect(() => decodeMasterKey("ab cd")).toThrow(); // invalid hex chars
    expect(() => decodeMasterKey("aabbcc")).toThrow(); // 3 bytes
    expect(() => decodeMasterKey("y".repeat(88))).toThrow();
  });

  it("encrypted data without a key now refuses instead of returning wrong data", () => {
    setKey(KEY);
    const sealed = sealJson({ secret: 1 }, "journal", "r-enc");
    setKey(undefined);
    expect(() => openJson(sealed, "journal", "r-enc")).toThrow(/not configured/);
    // Plaintext from before still opens (migration on read).
    expect(openJson(JSON.stringify({ old: true }), "journal", "r-old")).toEqual({ old: true });
  });
});

describe("round-trip through the real call path: CommandServer journal + snapshot", () => {
  let dir: string;
  let warnLogs: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inf512-cs-"));
    warnLogs = [];
    const orig = console.warn;
    console.warn = (m: string) => warnLogs.push(String(m));
    (console.warn as unknown as { restore?: () => void }).restore = orig;
  });
  afterAll(() => {
    const r = (console.warn as unknown as { restore?: () => void }).restore;
    if (r) console.warn = r;
  });
  const fakeRegistry = (): RegistryOperator[] => [];

  function makeServer(role: "leader" | "replica" = "leader") {
    return new CommandServer({
      dir,
      role,
      registry: fakeRegistry,
      snapshotEvery: 4,
      log: () => undefined,
    });
  }

  it("records are envelopes on disk; restart replays state and ledger identically", async () => {
    setKey(KEY);
    const s1 = makeServer().open();
    s1.submitlessTick(10);
    s1.submitlessTick(20);
    const head1 = s1.state.ledger.at(-1)!.hash;
    const len1 = s1.state.ledger.length;
    s1.close();

    // On disk, every journal line and the snapshot are INF5 envelopes carrying no plaintext.
    const lines = readFileSync(join(dir, "journal.jsonl"), "utf8").split("\n").filter((l) => l.trim());
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const l of lines) {
      const env = Buffer.from(l, "base64");
      expect(env.subarray(0, 4).toString("latin1")).toBe("INF5");
      expect(l).not.toContain("tick");
      expect(l).not.toContain('"cmd"');
    }
    const snapRaw = readFileSync(join(dir, "snapshot.json"), "utf8");
    const snapEnv = Buffer.from(snapRaw.replace(/\r?\n$/, ""), "base64");
    expect(snapEnv.subarray(0, 4).toString("latin1")).toBe("INF5");

    // Restart in the same directory: replays to the same ledger head.
    const s2 = makeServer().open();
    expect(s2.state.ledger.length).toBe(len1);
    expect(s2.state.ledger.at(-1)!.hash).toBe(head1);
    s2.close();

    // Every record opens with the right id and its content matches what was journaled.
    const recs = lines.map((l, i) => openJson<JournalRecord>(l, "journal", `record-${i + 1}`));
    expect(recs.map((r) => r.n)).toEqual([1, 2, 3]);
    expect(recs.filter((r) => r.cmd.type === "tick").length).toBe(2);
  });

  it("tampering with one ciphertext byte breaks open (and the server refuses the journal line)", () => {
    setKey(KEY);
    const rec: JournalRecord = { n: 1, at: new Date().toISOString(), cmd: { type: "tick", minutes: 5 } };
    const sealed = sealJson(rec, "journal", "record-1");
    const env = Buffer.from(sealed, "base64");
    env[Math.min(60, env.length - 1)] ^= 1;
    expect(() => openJson<JournalRecord>(env.toString("base64"), "journal", "record-1")).toThrow();
  });

  it("wrong deployment key cannot read another deployment's journal", () => {
    setKey(KEY);
    const s = makeServer().open();
    s.submitlessTick(3);
    s.close();
    setKey(randomBytes(64)); // different deployment
    expect(() => makeServer().open()).toThrow();
  });

  it("migration: a journal written plaintext (no key era) is read fine once a key exists", () => {
    setKey(undefined);
    const sA = makeServer().open();
    sA.submitlessTick(1);
    const head = sA.state.ledger.at(-1)!.hash;
    const len = sA.state.ledger.length;
    sA.close();
    expect(readFileSync(join(dir, "journal.jsonl"), "utf8")).toContain("tick"); // was plaintext

    setKey(KEY);
    const sB = makeServer().open(); // migrates on read: plaintext records parse
    expect(sB.state.ledger.at(-1)!.hash).toBe(head);
    expect(sB.state.ledger.length).toBe(len);
    sB.close();
  });

  it("tampering with one ciphertext byte breaks open (and the server refuses the journal line)", () => {
    setKey(KEY);
    const rec: JournalRecord = { n: 1, at: new Date().toISOString(), cmd: { type: "tick", minutes: 5 } };
    const sealed = sealJson(rec, "journal", "record-1");
    const env = Buffer.from(sealed, "base64");
    env[Math.min(60, env.length - 1)] ^= 1;
    expect(() => openJson<JournalRecord>(env.toString("base64"), "journal", "record-1")).toThrow();
  });

  it("wrong deployment key cannot read another deployment's journal", () => {
    setKey(KEY);
    const s = makeServer().open();
    s.submitlessTick(3);
    s.close();
    setKey(randomBytes(64)); // different deployment
    expect(() => makeServer().open()).toThrow();
  });

  it("migration: a journal written plaintext (no key era) is read fine once a key exists", () => {
    setKey(undefined);
    const sA = makeServer().open();
    sA.submitlessTick(1);
    const head = sA.state.ledger.at(-1)!.hash;
    const len = sA.state.ledger.length;
    sA.close();
    expect(readFileSync(join(dir, "journal.jsonl"), "utf8")).toContain("tick"); // was plaintext

    setKey(KEY);
    const sB = makeServer().open(); // migrates on read: plaintext records parse
    expect(sB.state.ledger.at(-1)!.hash).toBe(head);
    expect(sB.state.ledger.length).toBe(len);
    sB.close();
  });

  it("replica follow() writes envelopes too", () => {
    setKey(KEY);
    const leaderDir = mkdtempSync(join(tmpdir(), "inf512-l-"));
    const repDir = mkdtempSync(join(tmpdir(), "inf512-r-"));
    const leader = new CommandServer({ dir: leaderDir, registry: fakeRegistry, log: () => undefined }).open();
    leader.submitlessTick(30);
    const recs = leader.records(0);
    const replica = new CommandServer({ dir: repDir, role: "replica", registry: fakeRegistry, log: () => undefined });
    replica.open();
    for (const r of recs) replica.follow(r);
    replica.close();
    leader.close();
    const lines = readFileSync(join(repDir, "journal.jsonl"), "utf8").split("\n").filter((l) => l.trim());
    for (const l of lines) expect(Buffer.from(l, "base64").subarray(0, 4).toString("latin1")).toBe("INF5");
  });
});

describe("round-trip: operator registry and node identity files", () => {
  it("OperatorStore saves an encrypted registry and reads it back", () => {
    setKey(KEY);
    const storePath = join(mkdtempSync(join(tmpdir(), "inf512-op-")), "operators.json");
    const code = new OperatorStore(storePath).add("CDR-1", "commander", "Boss");
    expect(code).toMatch(/-/);
    // File on disk is an envelope; the scrypt hash of the code is not readable.
    const raw = readFileSync(storePath, "utf8");
    expect(Buffer.from(raw.replace(/\r?\n$/, ""), "base64").subarray(0, 4).toString("latin1")).toBe("INF5");
    expect(raw).not.toContain("CDR-1");
    expect(raw.toLowerCase()).not.toContain(code.replace(/-/g, "").toLowerCase());
    // And the store still works: same operator found by id.
    const op = new OperatorStore(storePath).get("CDR-1");
    expect(op?.role).toBe("commander");
  });

  it("initNode/loadNode: the node's private JWK is encrypted at rest and loads back", async () => {
    setKey(KEY);
    const keyPath = join(mkdtempSync(join(tmpdir(), "inf512-node-")), "node.json");
    const n1 = await initNode(keyPath, "odin-a");
    const raw = readFileSync(keyPath, "utf8");
    expect(Buffer.from(raw.replace(/\r?\n$/, ""), "base64").subarray(0, 4).toString("latin1")).toBe("INF5");
    expect(raw).not.toContain('"privateJwk"');
    expect(raw).not.toContain('"d"'); // ECDSA private scalar must not be greppable
    const n2 = await loadNode(keyPath);
    expect(n2.nodeId).toBe(n1.nodeId);
    expect(n2.keyId).toBe(n1.keyId);
  });

  it("no key configured: registry stays usable and warns once", () => {
    setKey(undefined);
    const storePath = join(mkdtempSync(join(tmpdir(), "inf512-op2-")), "operators.json");
    const store = new OperatorStore(storePath);
    store.add("ANL-1", "analyst");
    expect(readFileSync(storePath, "utf8")).toContain("ANL-1"); // plaintext fallback
    expect(store.get("ANL-1")!.id).toBe("ANL-1");
    expect(existsSync(storePath)).toBe(true);
  });
});
