import { readToolCalls } from "./tools";
import { ProviderError, type ChatRequest, type ChatResult, type Env, type ErrorKind, type Provider } from "./types";

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProviderError("timeout")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

interface ChatOutput {
  response?: unknown;
  tool_calls?: unknown;
  choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Workers AI through the binding in the owner's account: there is no key at all. */
export const cloudflare: Provider = {
  id: "cloudflare",
  configured: () => true,

  async embed(env: Env, texts: string[], timeoutMs: number) {
    const output = (await withTimeout(env.AI.run(EMBEDDING_MODEL, { text: texts }), timeoutMs)) as { data?: unknown; usage?: { prompt_tokens?: number } };
    const vectors = output?.data;
    if (!Array.isArray(vectors) || vectors.length !== texts.length || !vectors.every(Array.isArray)) throw new ProviderError("other", "bad_response");
    return { vectors: vectors as number[][], tokens: output.usage?.prompt_tokens ?? 0 };
  },

  async chat(env: Env, request: ChatRequest, timeoutMs: number): Promise<ChatResult> {
    if (!request.model.startsWith("@cf/")) throw new ProviderError("retired", "not_a_cloudflare_model");
    const output = (await withTimeout(
      env.AI.run(request.model, {
        messages: request.messages,
        max_tokens: request.maxTokens,
        temperature: 0.2,
        // With JSON mode Gemma writes JSON instead of calling a tool (tried 2026-12-30), so a request with tools asks
        // for JSON only in its instructions.
        ...(request.tools ? { tools: request.tools } : { response_format: { type: "json_object" } }),
        // Reasoning costs the owner tokens and is never shown.
        chat_template_kwargs: { enable_thinking: false },
      }),
      timeoutMs,
    )) as ChatOutput;
    const raw = output?.choices?.[0]?.message?.content ?? output?.response;
    // Some models answer JSON mode with an object instead of text.
    const content = typeof raw === "string" ? raw : raw && typeof raw === "object" ? JSON.stringify(raw) : "";
    return {
      content,
      tokensIn: output?.usage?.prompt_tokens ?? 0,
      tokensOut: output?.usage?.completion_tokens ?? 0,
      ...(request.tools ? { toolCalls: readToolCalls(output?.choices?.[0]?.message?.tool_calls ?? output?.tool_calls) } : {}),
    };
  },

  /** Workers AI puts its internal code in the error text: developers.cloudflare.com/workers-ai/platform/errors/ */
  mapError(error: unknown): ProviderError {
    if (error instanceof ProviderError) return error;
    const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
    const code = /\b(3036|3040|5028|5007|3042|3007|3008|5016|5018|5035|3023|3041|3006|5004)\b/.exec(text)?.[1];
    const kinds: Record<string, ErrorKind> = { "3036": "allowance", "3040": "busy", "5028": "retired", "5007": "retired", "3042": "retired", "3007": "timeout", "3008": "timeout" };
    if (code) return new ProviderError(kinds[code] ?? "other", code);
    if (/daily free allocation|neurons/i.test(text)) return new ProviderError("allowance");
    if (/capacity/i.test(text)) return new ProviderError("busy");
    return new ProviderError("other");
  },
};
