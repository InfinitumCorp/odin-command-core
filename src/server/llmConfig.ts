// Insert LLM: the commander plugs a model into the running console from the UI.
//
// The configuration (including the API key) lives in one file sealed at rest with
// inf512-v1, same as the operator registry. It never reaches the browser; only this
// non-secret status does:
//
//   { configured, provider, model, baseUrl, lastTest: { ok, detail, checkedAt } }
//
// Drafting routes through draftWithLlm when a config exists — Anthropic's messages API
// or any OpenAI-compatible chat-completions endpoint — and falls back to the
// environment-credentialled SDK path when it does not. Failures degrade to the
// rule-based drafter the console already shows.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { openFile, sealFile } from "./atRest";
import { DEFAULT_STORE_PATH as DEFAULT_OPERATOR_STORE } from "./operatorStore";
import { ProposalSchema, SYSTEM_PROMPT } from "./scalvs";
import type { Situation } from "../core/decide";
import type { CoaProposal } from "../core/types";

/** One operator-facing clause from a schema rejection. */
export function describeSchemaIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "schema mismatch";
}

export const LLM_ENV = "ODIN_LLM_CONFIG";

export type Provider = "anthropic" | "openai";

export interface LlmConfig {
  provider: Provider;
  model: string;
  baseUrl?: string;
  apiKey: string;
  updatedBy?: string;
  updatedAt: string;
}

interface Stored {
  config?: LlmConfig;
  lastTest?: TestResult;
}

export interface TestResult {
  ok: boolean;
  detail: string;
  checkedAt: string;
}

/** What the console may see. The API key never leaves the server. */
export interface LlmStatus {
  configured: boolean;
  provider?: Provider;
  model?: string;
  baseUrl?: string;
  lastTest?: TestResult;
}

const ConfigInput = z.object({
  provider: z.enum(["anthropic", "openai"]),
  model: z.string().min(1).max(120),
  baseUrl: z.string().max(300).optional(),
  /** Optional when a config is being edited: omitted means keep the stored key. */
  apiKey: z.string().min(8).max(400).optional(),
});

/** Where the sealed config lives, next to the operator store by default. */
export function llmConfigPath(): string {
  return process.env[LLM_ENV] ?? defaultPath();
}

function defaultPath(): string {
  // Mirror the operator store's directory so one state dir holds every secret.
  const store = process.env.ODIN_OPERATOR_STORE ?? DEFAULT_OPERATOR_STORE;
  const i = store.replace(/\\/g, "/").lastIndexOf("/");
  if (i < 0) return ".odin/llm.json";
  return `${store.slice(0, i)}/llm.json`;
}

export class LlmStore {
  readonly path: string;

  constructor(path: string = llmConfigPath()) {
    this.path = path;
  }

  private load(): Stored {
    if (!existsSync(this.path)) return {};
    try {
      return openFile<Stored>(readFileSync(this.path, "utf8"), "llm");
    } catch {
      console.warn(`[odin] unreadable LLM config at ${this.path}; ignoring it`);
      return {};
    }
  }

  private save(f: Stored) {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, sealFile(f, "llm"), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  /** Non-secret view for the console. */
  status(): LlmStatus {
    const f = this.load();
    return f.config
      ? {
          configured: true,
          provider: f.config.provider,
          model: f.config.model,
          baseUrl: f.config.baseUrl,
          lastTest: f.lastTest,
        }
      : { configured: false };
  }

  current(): LlmConfig | undefined {
    return this.load().config;
  }

  set(input: unknown, by: string): Promise<LlmStatus> {
    const parsed = ConfigInput.safeParse(input);
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "invalid LLM configuration");
    const base = parsed.data.baseUrl?.replace(/\/+$/, "");
    if (base) {
      try {
        const u = new URL(base);
        if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("protocol");
      } catch {
        throw new Error("baseUrl must be a valid http(s) URL");
      }
    }
    const previous = this.load().config;
    const apiKey = parsed.data.apiKey ?? previous?.apiKey;
    if (!apiKey) throw new Error("api key required for a first insert");
    if (parsed.data.apiKey === "" ) throw new Error("api key required");
    const f = this.load();
    f.config = { provider: parsed.data.provider, model: parsed.data.model, baseUrl: base, apiKey, updatedBy: by, updatedAt: new Date().toISOString() };
    this.save(f);
    return this.retest();
  }

  clear() {
    this.save({});
  }

  recordTest(t: TestResult) {
    const f = this.load();
    f.lastTest = t;
    this.save(f);
  }

  /** Probe the configured endpoint with a tiny request and remember the verdict. */
  async retest(): Promise<LlmStatus> {
    const cfg = this.current();
    if (!cfg) return this.status();
    let t: TestResult;
    try {
      await pingModel(cfg);
      t = { ok: true, detail: `answered for ${cfg.model}`, checkedAt: new Date().toISOString() };
    } catch (e) {
      t = { ok: false, detail: e instanceof Error ? e.message : String(e), checkedAt: new Date().toISOString() };
    }
    this.recordTest(t);
    return { ...this.status(), lastTest: t };
  }
}

/** Normalised view of a config: no trailing slash on a custom base URL. */
const normalised = (cfg: LlmConfig): LlmConfig => ({ ...cfg, baseUrl: cfg.baseUrl?.replace(/\/+$/, "") });

/** Minimal live request used by Save & test. Throws an operator-readable error. */
async function pingModel(cfg: LlmConfig): Promise<void> {
  const res = await fetchLlm(normalised(cfg), cfg.provider === "anthropic" ? "/v1/messages" : "/v1/chat/completions", {
    model: cfg.model,
    max_tokens: 16,
    messages: [{ role: "user", content: "ping" }],
  });
  if (!res.ok) throw new Error(await responseError(res));
}

interface LlmResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

async function fetchLlm(cfg: LlmConfig, path: string, body: unknown): Promise<LlmResponse> {
  const url = `${cfg.baseUrl ?? (cfg.provider === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com")}${path}`;
  const headers: Record<string, string> =
    cfg.provider === "anthropic"
      ? { "content-type": "application/json", "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01" }
      : { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` };
  return (await globalThis.fetch(url, { method: "POST", headers, body: JSON.stringify(body) })) as unknown as LlmResponse;
}

async function responseError(res: LlmResponse): Promise<string> {
  const body = await res.text().catch(() => "");
  let detail = "";
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string };
    detail = typeof j.error === "string" ? j.error : j.error?.message ?? "";
  } catch {
    detail = body.slice(0, 200);
  }
  return `HTTP ${res.status}${detail ? `: ${detail}` : ""}`;
}

/**
 * One drafting call through the inserted model. The system prompt and schema are the
 * SCALVS ones; the answer is schema-checked before it reaches validation, exactly like
 * the SDK path.
 */
export async function draftWithLlm(situation: Situation, config: LlmConfig): Promise<{ proposals: CoaProposal[]; model: string }> {
  const cfg = normalised(config);
  const userMessage = `Situation:\n${JSON.stringify(situation, null, 2)}\n\nRespond with JSON matching: {"coas":[{"title":string,"rationale":string,"risk":"low"|"medium"|"high","actions":[{"assetId":string,"verb":"observe"|"relay"|"resupply"|"evacuate","target":{"x":number,"y":number},"note":string}]}]}`;
  const res =
    cfg.provider === "anthropic"
      ? await fetchLlm(cfg, "/v1/messages", {
          model: cfg.model,
          max_tokens: 8000,
          system: SYSTEM_PROMPT,
          messages: [{ role: "user", content: userMessage }],
        })
      : await fetchLlm(cfg, "/v1/chat/completions", {
          model: cfg.model,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userMessage },
          ],
          response_format: { type: "json_object" },
        });

  if (!res.ok) throw new Error(await responseError(res));
  const payload = JSON.parse(await res.text()) as Record<string, unknown>;

  const text =
    cfg.provider === "anthropic"
      ? Array.isArray(payload.content)
        ? (payload.content as Array<{ type: string; text?: string }>).flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("")
        : ""
      : ((payload.choices as Array<{ message?: { content?: string } }> | undefined)?.[0]?.message?.content ?? "");

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("inserted model returned non-JSON output");
  }
  const parsed = ProposalSchema.safeParse(json);
  if (!parsed.success) throw new Error(describeSchemaIssue(parsed.error));
  return { proposals: parsed.data.coas, model: cfg.model };
}
