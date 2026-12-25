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
}

export interface ChatTurn {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatTurn[];
  maxTokens: number;
}

export interface ChatResult {
  content: string;
  tokensIn: number;
  tokensOut: number;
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
