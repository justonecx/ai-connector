import type { ToolCall } from "./types";

export const MAX_TOOL_CALLS = 8;
export const MAX_ARGUMENT_CHARS = 8_000;

/**
 * The tool calls of a model's answer. Models write them in more than one shape: OpenAI's
 * `{ id, function: { name, arguments: "..." } }`, or `{ name, arguments: {...} }`. A call that cannot be read is dropped.
 */
export function readToolCalls(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: ToolCall[] = [];
  const ids = new Set<string>();
  for (const item of value as Array<{ id?: unknown; name?: unknown; arguments?: unknown; function?: { name?: unknown; arguments?: unknown } } | null>) {
    const source = item?.function ?? item;
    const name = source?.name;
    const raw = source?.arguments;
    const args = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
    if (typeof name !== "string" || !name || name.length > 64 || args.length > MAX_ARGUMENT_CHARS) continue;
    let id = typeof item?.id === "string" && item.id.length <= 200 ? item.id : "";
    if (!id || ids.has(id)) id = `call_${crypto.randomUUID().replace(/-/g, "")}`;
    ids.add(id);
    calls.push({ id, name, arguments: args });
    if (calls.length === MAX_TOOL_CALLS) break;
  }
  return calls;
}
