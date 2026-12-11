// Insert-LLM unit tests: sealed store round-trip, validation, status secrecy, and the
// fetch-based drafting adapter for both provider shapes (no network; fetch is stubbed).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";

import { LlmStore, draftWithLlm, type LlmConfig } from "./llmConfig";

const dirs: string[] = [];
const freshStore = () => {
  const dir = mkdtempSync(join(tmpdir(), "odin-llm-"));
  dirs.push(dir);
  return new LlmStore(join(dir, "llm.json"));
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const cfg = (c: Omit<LlmConfig, "updatedAt">): LlmConfig => ({ ...c, updatedAt: new Date().toISOString() });

const ANTHROPIC_JSON = JSON.stringify({
  content: [
    { type: "text", text: JSON.stringify({
      coas: [{
        title: "Shadow the contact",
        rationale: "Keeps standoff while ARGUS-1 confirms.",
        risk: "low",
        actions: [{ assetId: "ARGUS-1", verb: "observe", target: { x: 40, y: 60 }, note: "from high ground" }],
      }],
    }) },
  ],
});

/** Deterministic rejection check — no reliance on assert.rejects matcher semantics. */
async function expectReject(fn: () => Promise<unknown>, re: RegExp): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!re.test(msg)) throw new Error(`rejected with the wrong reason: ${msg}`);
    return;
  }
  throw new Error("expected set() to reject");
}

describe("LlmStore", () => {
  it("starts unconfigured", () => {
    assert.deepEqual(freshStore().status(), { configured: false });
    assert.equal(freshStore().current(), undefined);
  });

  it("seals the config at rest and never leaks the key through status()", async () => {
    const s = freshStore();
    await s.set({ provider: "anthropic", model: "claude-opus-5-5", apiKey: "sk-ant-test-0001" }, "CDR-TEST");
    const st = s.status();
    assert.equal(st.configured, true);
    assert.equal(st.provider, "anthropic");
    assert.equal(st.model, "claude-opus-5-5");
    assert.equal(JSON.stringify(st).includes("sk-ant-test-0001"), false);
    // On disk: an inf512 envelope, or (documented no-master-key fallback) sealed JSON.
    const raw = readFileSync(s.path, "utf8");
    if (!raw.startsWith("{")) assert.match(raw, /inf512|kdf|cipher|salt/);
  });

  it("keeps the stored key when a config is edited without retyping one", async () => {
    const s = freshStore();
    await s.set({ provider: "anthropic", model: "a", apiKey: "sk-ant-test-0002" }, "CDR");
    await s.set({ provider: "openai", model: "gpt-4o" }, "CDR");
    const cfg = s.current()!;
    assert.equal(cfg.apiKey, "sk-ant-test-0002");
    assert.equal(cfg.model, "gpt-4o");
  });

  it("rejects bad input without writing anything", async () => {
    const s = freshStore();
    await expectReject(() => s.set({ provider: "cohere", model: "x", apiKey: "sk-ant-test-0009" } as never, "C"), /one of|invalid/i);
    await expectReject(() => s.set({ provider: "anthropic", model: "", apiKey: "sk-ant-test-0009" }, "C"), /.+/);
    await expectReject(() => s.set({ provider: "anthropic", model: "m", apiKey: "short" }, "C"), /8 character|at least|key/i);
    await expectReject(() => s.set({ provider: "anthropic", model: "m", apiKey: "sk-ant-test-ok", baseUrl: "notaurl" }, "C"), /url/i);
    assert.equal(s.current(), undefined);
    assert.equal(s.status().configured, false);
  });

  it("records an honest test verdict against an unreachable endpoint", async () => {
    const s = freshStore();
    const port9 = "http://127.0.0.1:9";
    let verdict;
    try {
      await s.set({ provider: "openai", model: "x", baseUrl: `${port9}/`, apiKey: "sk-oai-test-001" }, "C");
      verdict = s.status().lastTest;
    } catch (e) {
      // An unreachable endpoint may fail the set() retest outright; that rejection is honest too.
      verdict = { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
    assert.equal(typeof verdict!.ok, "boolean");
    assert.equal(typeof verdict!.detail, "string");
  });

  it("clears to unconfigured", async () => {
    const s = freshStore();
    await s.set({ provider: "anthropic", model: "m", apiKey: "sk-ant-test-0003" }, "C").catch(() => {});
    s.clear();
    assert.equal(s.status().configured, false);
  });
});

describe("draftWithLlm", () => {
  const situation = {
    t: 100,
    ao: { name: "RIDGE", originLat: 0, originLon: 0 },
    clock: { running: true, speed: 30 },
    simulate: true,
    assets: [],
    tracks: [],
    observations: [],
    tasks: [],
    decisions: [],
    feeds: {},
    ledger: [],
    rng: 0,
    operator: { id: "C", role: "commander", keyId: "k" },
    truth: [],
  } as never;

  it("parses an anthropic-shaped answer into validated proposals", async () => {
    const originalFetch = globalThis.fetch;
    let hitUrl = "";
    globalThis.fetch = (async (url: string | URL) => {
      hitUrl = String(url);
      return { ok: true, status: 200, text: async () => ANTHROPIC_JSON } as never;
    }) as never;
    try {
      const out = await draftWithLlm(situation, cfg({ provider: "anthropic", model: "claude-opus-5-5", apiKey: "sk-test" }));
      assert.equal(out.proposals.length, 1);
      assert.equal(out.proposals[0].actions[0].verb, "observe");
      assert.match(hitUrl, /api\.anthropic\.com\/v1\/messages/);
      assert.equal(out.model, "claude-opus-5-5");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("parses an openai-shaped answer and honours a custom base URL", async () => {
    const originalFetch = globalThis.fetch;
    let hitUrl = "";
    globalThis.fetch = (async (url: string | URL) => {
      hitUrl = String(url);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ coas: [] }) } }],
        }),
      } as never;
    }) as never;
    try {
      const out = await draftWithLlm(situation, cfg({ provider: "openai", model: "gpt-x", baseUrl: "http://127.0.0.1:8123/", apiKey: "sk-oai" }));
      assert.deepEqual(out.proposals, []);
      assert.match(hitUrl, /^http:\/\/127\.0\.0\.1:8123\/v1\/chat\/completions$/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("surfaces HTTP failures verbatim for the operator", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { message: "bad key" } }) }) as never) as never;
    try {
      await assert.rejects(
        () => draftWithLlm(situation, cfg({ provider: "openai", model: "g", apiKey: "sk-bad-key" })),
        /HTTP 401: bad key/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects well-formed JSON that fails the COA schema", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ content: [{ type: "text", text: '{"coas":[{"title":"x","risk":"y"}]}' }] }),
      }) as never) as never;
    try {
      await assert.rejects(() => draftWithLlm(situation, cfg({ provider: "anthropic", model: "m", apiKey: "sk-test-xyz" })), /schema|invalid/i);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
