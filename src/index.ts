import { Guard } from "./guard";
import { JUSTONECX_PUBLIC_KEYS } from "./keys";
import { PROVIDERS } from "./providers";
import { cloudflare, EMBEDDING_MODEL } from "./providers/cloudflare";
import { ProviderError, type ChatRequest, type ChatTurn, type Env, type Provider } from "./providers/types";
import { verifyRequest } from "./verify";

export { Guard };

const VERSION = "1.0.0";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_OUTPUT_TOKENS = 600;
const MAX_EMBED_TEXTS = 20;
const MAX_TEXT_CHARS = 8_000;
const MAX_MESSAGES = 20;
const MAX_CHAT_CHARS = 60_000;
const DEFAULT_DAILY_LIMIT = 5_000;
// JustOneCX waits 25 seconds, so a backup must fit inside that too.
const ONLY_ATTEMPT_MS = 22_000;
const FIRST_ATTEMPT_MS = 14_000;
const BACKUP_ATTEMPT_MS = 8_000;

const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
/** `source` says whether the connector itself refused, or the AI provider did. */
const refuse = (status: number, kind: string, reason: string, source: "connector" | "provider" = "connector", provider: string | null = null) =>
  reply(status, { version: VERSION, error: { source, kind, reason, provider } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return health(env);
    if (request.method !== "POST" || (path !== "/v1/embed" && path !== "/v1/chat")) return new Response("Not found", { status: 404 });

    const body = await readLimited(request);
    if (!body) return refuse(413, "other", "too_large");
    const verified = await verifyRequest(request, path, body, env.CONNECTION_CODE ?? "");
    // A clock slip passes by itself; the other refusals need someone to fix the setup.
    if (typeof verified === "string") return refuse(401, verified === "stale" ? "other" : "auth", verified);

    const limit = Number(env.DAILY_REQUEST_LIMIT) > 0 ? Math.floor(Number(env.DAILY_REQUEST_LIMIT)) : DEFAULT_DAILY_LIMIT;
    const admission = await env.GUARD.get(env.GUARD.idFromName("guard")).admit(verified.nonce, limit);
    if (admission === "replay") return refuse(401, "other", "replay");
    if (admission === "daily_limit") return refuse(429, "allowance", "daily_limit");

    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return refuse(400, "other", "bad_request");
    }
    return path === "/v1/embed" ? embed(env, input) : chat(env, input);
  },
};

function health(env: Env): Response {
  const backup = backupOf(env);
  return reply(200, {
    service: "justonecx-ai-connector",
    version: VERSION,
    // False until the owner has pasted the connection code and the project has its public key.
    ready: Boolean(env.CONNECTION_CODE?.trim()) && !Object.keys(JUSTONECX_PUBLIC_KEYS).some((id) => id.startsWith("REPLACE_")),
    providers: Object.fromEntries(Object.values(PROVIDERS).map((provider) => [provider.id, { configured: provider.configured(env) }])),
    models: { search: EMBEDDING_MODEL },
    backup: backup ? { provider: backup.provider.id, model: backup.model } : null,
  });
}

/** The body, or null when it is larger than the limit. Read in pieces, so a huge upload is never held in memory. */
async function readLimited(request: Request): Promise<ArrayBuffer | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const whole = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    whole.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return whole.buffer;
}

/** Search always runs on Cloudflare, whatever writes the answers. */
async function embed(env: Env, input: unknown): Promise<Response> {
  const texts = (input as { input?: unknown } | null)?.input;
  if (!Array.isArray(texts) || texts.length === 0 || texts.length > MAX_EMBED_TEXTS || !texts.every((text) => typeof text === "string" && text && text.length <= MAX_TEXT_CHARS)) {
    return refuse(400, "other", "bad_request");
  }
  try {
    const result = await cloudflare.embed!(env, texts as string[], ONLY_ATTEMPT_MS);
    return reply(200, { version: VERSION, model: EMBEDDING_MODEL, ...result });
  } catch (error) {
    const mapped = cloudflare.mapError(error);
    return refuse(502, mapped.kind, mapped.reason ?? "provider", "provider", cloudflare.id);
  }
}

function backupOf(env: Env): { provider: Provider; model: string } | null {
  const id = env.BACKUP_PROVIDER?.trim() ?? "";
  const model = env.BACKUP_MODEL?.trim() ?? "";
  const provider = Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : undefined;
  return provider && model && provider.configured(env) ? { provider, model } : null;
}

const isFree = (model: string) => model.endsWith(":free");

function chatRequest(input: unknown): (ChatRequest & { provider: string }) | null {
  const value = input as { provider?: unknown; model?: unknown; messages?: unknown; maxTokens?: unknown } | null;
  const messages = value?.messages;
  if (typeof value?.provider !== "string" || typeof value.model !== "string" || !value.model || value.model.length > 150) return null;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) return null;
  let size = 0;
  const turns: ChatTurn[] = [];
  for (const message of messages as Array<{ role?: unknown; content?: unknown }>) {
    const role = message?.role;
    const content = message?.content;
    if ((role !== "system" && role !== "user" && role !== "assistant") || typeof content !== "string") return null;
    size += content.length;
    turns.push({ role, content });
  }
  if (size > MAX_CHAT_CHARS) return null;
  const asked = Number(value.maxTokens);
  return { provider: value.provider, model: value.model, messages: turns, maxTokens: asked > 0 ? Math.min(Math.floor(asked), MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS };
}

/** The chosen provider, then the owner's backup if they set one, then an error so a person answers. */
async function chat(env: Env, input: unknown): Promise<Response> {
  const request = chatRequest(input);
  if (!request) return refuse(400, "other", "bad_request");
  const primary = Object.hasOwn(PROVIDERS, request.provider) ? PROVIDERS[request.provider] : undefined;
  // An unknown provider means this copy of the connector is older than the app.
  if (!primary) return refuse(400, "other", "unknown_provider");

  let backup = backupOf(env);
  if (backup && backup.provider.id === primary.id && backup.model === request.model) backup = null;
  // Never from a free model to a paid one on the same provider.
  if (backup && isFree(request.model) && backup.provider.id === primary.id && !isFree(backup.model)) backup = null;

  const attempt = async (provider: Provider, model: string, timeoutMs: number) => {
    try {
      const result = await provider.chat(env, { model, messages: request.messages, maxTokens: request.maxTokens }, timeoutMs);
      return { ok: true as const, result };
    } catch (error) {
      return { ok: false as const, error: provider.mapError(error) };
    }
  };
  const answer = (provider: Provider, model: string, result: object, extra: object) => reply(200, { version: VERSION, provider: provider.id, model, ...result, ...extra });

  const first = await attempt(primary, request.model, backup ? FIRST_ATTEMPT_MS : ONLY_ATTEMPT_MS);
  if (first.ok) return answer(primary, request.model, first.result, {});
  const failure: ProviderError = first.error;
  if (backup) {
    const second = await attempt(backup.provider, backup.model, BACKUP_ATTEMPT_MS);
    if (second.ok) return answer(backup.provider, backup.model, second.result, { primaryError: { provider: primary.id, kind: failure.kind } });
  }
  // The chosen provider's problem is the one the owner has to fix.
  return refuse(502, failure.kind, failure.reason ?? "provider", "provider", primary.id);
}
