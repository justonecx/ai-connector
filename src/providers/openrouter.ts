import { readToolCalls } from "./tools";
import { ProviderError, type ChatRequest, type ChatResult, type Env, type Provider } from "./types";

const URL = "https://openrouter.ai/api/v1/chat/completions";

interface OpenRouterError {
  code?: number | string;
  message?: string;
  metadata?: { headers?: Record<string, string> };
}

/** Carries the status and the error object, so mapError can read them. Never logged or returned. */
class Failure {
  constructor(
    readonly status: number,
    readonly error: OpenRouterError,
    readonly resetHeader: string | null,
  ) {}
}

const key = (env: Env) => {
  const value = env.OPENROUTER_API_KEY?.trim() ?? "";
  // "none" (the default on the setup page) and empty both mean: not set up.
  return value.startsWith("sk-or-") ? value : null;
};

/** Many models refuse to answer without thinking first. OpenRouter says so at once, before any tokens are used. */
const MUST_REASON = /reasoning is (mandatory|required)|reasoning.*cannot be disabled/i;
/** Thinking counts as output, so the answer needs this much room on top. */
const REASONING_TOKENS = 1500;

async function send(env: Env, apiKey: string, request: ChatRequest, reasoning: object, maxTokens: number, signal: AbortSignal): Promise<ChatResult> {
  const response = await fetch(URL, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      model: request.model,
      messages: request.messages,
      max_tokens: maxTokens,
      temperature: 0.2,
      // Many models do not call tools in JSON mode; the instructions still ask for JSON.
      ...(request.tools ? { tools: request.tools } : { response_format: { type: "json_object" } }),
      reasoning,
      // "deny" unless the owner chose otherwise in their own Cloudflare settings.
      provider: { data_collection: env.OPENROUTER_DATA_COLLECTION === "allow" ? "allow" : "deny" },
    }),
  });
  const body = (await response.json().catch((error: unknown) => {
    // Running out of time while reading the answer is a timeout, not an empty answer.
    if (signal.aborted) throw error;
    return null;
  })) as {
    error?: OpenRouterError;
    choices?: Array<{ error?: OpenRouterError; message?: { content?: unknown; tool_calls?: unknown } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  } | null;
  // Errors during generation can arrive with status 200.
  const failed = body?.error ?? body?.choices?.[0]?.error;
  if (!response.ok || failed || !body) {
    throw new Failure(response.ok ? Number(failed?.code) || 502 : response.status, failed ?? {}, response.headers.get("x-ratelimit-reset"));
  }
  const content = body.choices?.[0]?.message?.content;
  return {
    content: typeof content === "string" ? content : "",
    tokensIn: body.usage?.prompt_tokens ?? 0,
    tokensOut: body.usage?.completion_tokens ?? 0,
    ...(request.tools ? { toolCalls: readToolCalls(body.choices?.[0]?.message?.tool_calls) } : {}),
  };
}

export const openrouter: Provider = {
  id: "openrouter",
  configured: (env: Env) => key(env) !== null,

  async chat(env: Env, request: ChatRequest, timeoutMs: number): Promise<ChatResult> {
    const apiKey = key(env);
    if (!apiKey) throw new ProviderError("auth", "no_key");
    // One time limit for both tries.
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      return await send(env, apiKey, request, { enabled: false }, request.maxTokens, signal);
    } catch (error) {
      if (!(error instanceof Failure) || !MUST_REASON.test(String(error.error.message ?? ""))) throw error;
      return await send(env, apiKey, request, { effort: "low" }, request.maxTokens + REASONING_TOKENS, signal);
    }
  },

  mapError(error: unknown): ProviderError {
    if (error instanceof ProviderError) return error;
    if (!(error instanceof Failure)) {
      const name = (error as Error)?.name;
      return new ProviderError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "other");
    }
    const { status } = error;
    const message = String(error.error.message ?? "");
    if (status === 401 || /key.*(expired|disabled)|invalid.*(api )?key|no auth credentials|user not found/i.test(message)) return new ProviderError("auth");
    if (status === 402 || /insufficient credits|key limit exceeded|spending limit/i.test(message)) return new ProviderError("credits");
    if (status === 429) {
      // Daily free-model limit or a per-minute one: the message names it, and the reset time is far away for the daily one.
      const reset = Number(error.error.metadata?.headers?.["X-RateLimit-Reset"] ?? error.resetHeader ?? 0);
      const daily = /per[- ]day|daily/i.test(message) || (!/per[- ]min/i.test(message) && reset - Date.now() > 5 * 60_000);
      return new ProviderError(daily ? "allowance" : "busy");
    }
    if (status === 408) return new ProviderError("timeout");
    if (/data policy/i.test(message)) return new ProviderError("other", "data_policy");
    if (status === 404 || /not a valid model|no endpoints found|deprecated/i.test(message)) return new ProviderError("retired");
    if (status === 502 || status === 503) return new ProviderError("busy");
    return new ProviderError("other", String(status));
  },
};
