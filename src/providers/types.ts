export interface Env {
  AI: { run(model: string, input: unknown): Promise<unknown> };
  GUARD: DurableObjectNamespace<import("../guard").Guard>;
  CONNECTION_CODE?: string;
  OPENROUTER_API_KEY?: string;
  /** Optional, added by the owner in the Cloudflare dashboard. See the README. */
  OPENROUTER_DATA_COLLECTION?: string;
  BACKUP_PROVIDER?: string;
  BACKUP_MODEL?: string;
  DAILY_REQUEST_LIMIT?: string;
  /** Any OpenAI-compatible service, set by the owner. See the README. */
  CUSTOM_AI_BASE_URL?: string;
  CUSTOM_AI_API_KEY?: string;
  CUSTOM_AI_TOKENS_PARAM?: string;
}

/** OpenAI's format, which is also what JustOneCX sends. */
export interface ChatTurn {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** On an assistant turn that asked for tools. */
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  /** On the tool turn that answers one of them. */
  tool_call_id?: string;
}

/** A tool the model may ask for. The connector only describes it to the model; it never calls one. */
export interface ChatTool {
  type: "function";
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}

export interface ToolCall {
  id: string;
  name: string;
  /** A JSON string, as the model wrote it. */
  arguments: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatTurn[];
  maxTokens: number;
  tools?: ChatTool[];
}

export interface ChatResult {
  content: string;
  tokensIn: number;
  tokensOut: number;
  /** Only when the request offered tools. */
  toolCalls?: ToolCall[];
}

export type ErrorKind = "auth" | "allowance" | "credits" | "busy" | "retired" | "timeout" | "other";

/** What went wrong, in words the caller understands. Never carries a key, a message or a provider's response text. */
export class ProviderError extends Error {
  constructor(
    readonly kind: ErrorKind,
    readonly reason: string | null = null,
  ) {
    super(kind);
  }
}

export interface Provider {
  id: string;
  /** Whether the owner has set up what this provider needs. */
  configured(env: Env): boolean;
  /** Only the search provider has this: search always runs on Cloudflare. */
  embed?(env: Env, texts: string[], timeoutMs: number): Promise<{ vectors: number[][]; tokens: number }>;
  chat(env: Env, request: ChatRequest, timeoutMs: number): Promise<ChatResult>;
  mapError(error: unknown): ProviderError;
}
