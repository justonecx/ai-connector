import { readToolCalls } from "./tools";
import { ProviderError, type ChatRequest, type ChatResult, type Env, type Provider } from "./types";

/** The status and the error text of a refused call, so mapError can read them. Never logged or returned. */
class Failure {
  constructor(
    readonly status: number,
    readonly message: string,
  ) {}
}

/** Empty and "none" (the default on the setup page) both mean: not set up. */
const setting = (value: string | undefined) => {
  const text = value?.trim() ?? "";
  return text === "none" ? "" : text;
};

function settings(env: Env): { url: string; key: string; tokensParam: string } | null {
  const base = setting(env.CUSTOM_AI_BASE_URL);
  const key = setting(env.CUSTOM_AI_API_KEY);
  if (!base || !key) return null;
  try {
    const url = new URL(base);
    // https only, so the key is never sent in the clear.
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    const tokensParam = setting(env.CUSTOM_AI_TOKENS_PARAM);
    return { url: `${url.href.replace(/\/+$/, "")}/chat/completions`, key, tokensParam: /^max_[a-z_]{1,40}$/.test(tokensParam) ? tokensParam : "max_tokens" };
  } catch {
    return null;
  }
}

interface Completion {
  error?: { message?: unknown; code?: unknown };
  choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Any OpenAI-compatible service. Its address and key are the owner's settings and never leave this Worker's account. */
export const custom: Provider = {
  id: "custom",
  configured: (env: Env) => settings(env) !== null,

  async chat(env: Env, request: ChatRequest, timeoutMs: number): Promise<ChatResult> {
    const target = settings(env);
    if (!target) throw new ProviderError("auth", "no_key");
    const signal = AbortSignal.timeout(timeoutMs);
    const send = async (json: boolean) => {
      const response = await fetch(target.url, {
        method: "POST",
        headers: { authorization: `Bearer ${target.key}`, "content-type": "application/json" },
        signal,
        // A redirect could carry the key and the chat somewhere the owner did not choose.
        redirect: "manual",
        body: JSON.stringify({
          model: request.model,
          messages: request.messages,
          [target.tokensParam]: request.maxTokens,
          ...(request.tools ? { tools: request.tools } : json ? { response_format: { type: "json_object" } } : {}),
        }),
      });
      const body = (await response.json().catch((error: unknown) => {
        if (signal.aborted) throw error;
        return null;
      })) as Completion | null;
      if (!response.ok || !body || body.error) {
        throw new Failure(response.ok ? 502 : response.status, `${String(body?.error?.code ?? "")} ${String(body?.error?.message ?? "")}`);
      }
      return body;
    };
    let body: Completion;
    try {
      body = await send(true);
    } catch (error) {
      // Not every service has JSON mode. Refused before any answer was written, so asking again costs nothing.
      if (!(error instanceof Failure) || error.status !== 400 || request.tools || !/response_format|json_object/i.test(error.message)) throw error;
      body = await send(false);
    }
    const message = body.choices?.[0]?.message;
    if (!message) throw new ProviderError("other", "bad_response");
    return {
      content: typeof message.content === "string" ? message.content : "",
      tokensIn: body.usage?.prompt_tokens ?? 0,
      tokensOut: body.usage?.completion_tokens ?? 0,
      ...(request.tools ? { toolCalls: readToolCalls(message.tool_calls) } : {}),
    };
  },

  mapError(error: unknown): ProviderError {
    if (error instanceof ProviderError) return error;
    if (!(error instanceof Failure)) {
      const name = (error as Error)?.name;
      return new ProviderError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "other");
    }
    const { status, message } = error;
    if (status === 401 || status === 403) return new ProviderError("auth");
    if (status === 402 || /insufficient[_ ](quota|credits|balance|funds)/i.test(message)) return new ProviderError("credits");
    if (status === 429) return new ProviderError(/per[- ]day|daily/i.test(message) ? "allowance" : "busy");
    if (status === 408) return new ProviderError("timeout");
    if (status === 404 || /model[_ ]not[_ ]found|does not exist|deprecated/i.test(message)) return new ProviderError("retired");
    if (status === 502 || status === 503 || status === 529) return new ProviderError("busy");
    return new ProviderError("other", String(status));
  },
};
