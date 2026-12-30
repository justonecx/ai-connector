import { MAX_ARGUMENT_CHARS, MAX_TOOL_CALLS } from "./providers/tools";
import type { ChatRequest, ChatTool, ChatTurn } from "./providers/types";

const MAX_OUTPUT_TOKENS = 600;
const MAX_MESSAGES = 20;
const MAX_CHAT_CHARS = 60_000;
const MAX_TOOLS = 20;
// Only for requests with tools: eight turns of history, the instructions, three rounds of up to three lookups each,
// and one request to reword. Lookup results and tool definitions need the extra room.
const MAX_TOOL_MESSAGES = 24;
const MAX_TOOL_CHAT_CHARS = 200_000;

const TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/;
/** A model can ask for a tool that does not exist; that call is still part of the conversation. */
const CALLED_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const INPUT_TYPES = ["string", "number", "integer", "boolean"];

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
const isId = (value: unknown): value is string => isText(value, 200) && value.length > 0;

/** Inputs are a flat list: each one a text, number, whole number or yes/no, a text optionally with choices. */
function readParameters(value: unknown): Record<string, unknown> | null {
  if (!isObject(value) || value.type !== "object" || !isObject(value.properties)) return null;
  const entries = Object.entries(value.properties);
  if (entries.length > 16) return null;
  const properties: [string, unknown][] = [];
  for (const [name, input] of entries) {
    if (!INPUT_NAME.test(name) || !isObject(input) || !INPUT_TYPES.includes(input.type as string)) return null;
    if (input.description !== undefined && !isText(input.description, 1_000)) return null;
    const choices = input.enum;
    if (choices !== undefined && !(Array.isArray(choices) && choices.length > 0 && choices.every((choice) => isText(choice, 500)))) return null;
    properties.push([name, { type: input.type, ...(input.description === undefined ? {} : { description: input.description }), ...(choices === undefined ? {} : { enum: choices }) }]);
  }
  const required = value.required ?? [];
  const names = new Set(entries.map(([name]) => name));
  if (!Array.isArray(required) || !required.every((name) => typeof name === "string" && names.has(name))) return null;
  return { type: "object", properties: Object.fromEntries(properties), required, additionalProperties: false };
}

function readTools(value: unknown): ChatTool[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TOOLS) return null;
  const tools: ChatTool[] = [];
  const names = new Set<string>();
  for (const item of value as unknown[]) {
    const fn = isObject(item) && item.type === "function" && isObject(item.function) ? item.function : null;
    if (!fn || typeof fn.name !== "string" || !TOOL_NAME.test(fn.name) || names.has(fn.name)) return null;
    if (fn.description !== undefined && !isText(fn.description, 1_000)) return null;
    const parameters = readParameters(fn.parameters);
    if (!parameters) return null;
    names.add(fn.name);
    tools.push({ type: "function", function: { name: fn.name, ...(fn.description === undefined ? {} : { description: fn.description }), parameters } });
  }
  return tools;
}

/** Some model templates read the arguments of earlier calls as JSON and fail on anything else. */
function asObjectText(value: string): string {
  try {
    if (isObject(JSON.parse(value))) return value;
  } catch {
    // Not JSON.
  }
  return "{}";
}

function readCalls(value: unknown, ids: Set<string>): ChatTurn["tool_calls"] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TOOL_CALLS) return null;
  const calls: NonNullable<ChatTurn["tool_calls"]> = [];
  for (const item of value as unknown[]) {
    const fn = isObject(item) && item.type === "function" && isObject(item.function) ? item.function : null;
    const id = isObject(item) ? item.id : null;
    if (!fn || !isId(id) || typeof fn.name !== "string" || !CALLED_NAME.test(fn.name) || !isText(fn.arguments, MAX_ARGUMENT_CHARS)) return null;
    ids.add(id);
    calls.push({ id, type: "function", function: { name: fn.name, arguments: asObjectText(fn.arguments) } });
  }
  return calls;
}

/** The body of `/v1/chat`, checked field by field. Null when anything is wrong. */
export function chatRequest(input: unknown): (ChatRequest & { provider: string }) | null {
  const value = input as { provider?: unknown; model?: unknown; messages?: unknown; maxTokens?: unknown; tools?: unknown } | null;
  const messages = value?.messages;
  if (typeof value?.provider !== "string" || typeof value.model !== "string" || !value.model || value.model.length > 150) return null;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_TOOL_MESSAGES) return null;
  const tools = value.tools === undefined ? undefined : readTools(value.tools);
  if (tools === null) return null;

  let size = tools ? JSON.stringify(tools).length : 0;
  let withTools = !!tools;
  const turns: ChatTurn[] = [];
  const callIds = new Set<string>();
  for (const message of messages as Array<{ role?: unknown; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown } | null>) {
    const role = message?.role;
    const content = message?.content;
    if (typeof content !== "string") return null;
    size += content.length;
    if (role === "tool") {
      const id = message?.tool_call_id;
      if (!isId(id) || !callIds.has(id)) return null;
      withTools = true;
      turns.push({ role, content, tool_call_id: id });
    } else if (role === "assistant" && message?.tool_calls !== undefined) {
      const calls = readCalls(message.tool_calls, callIds);
      if (!calls) return null;
      withTools = true;
      size += calls.reduce((sum, call) => sum + call.function.arguments.length, 0);
      turns.push({ role, content, tool_calls: calls });
    } else if (role === "system" || role === "user" || role === "assistant") {
      turns.push({ role, content });
    } else {
      return null;
    }
  }
  if (messages.length > (withTools ? MAX_TOOL_MESSAGES : MAX_MESSAGES) || size > (withTools ? MAX_TOOL_CHAT_CHARS : MAX_CHAT_CHARS)) return null;
  const asked = Number(value.maxTokens);
  return {
    provider: value.provider,
    model: value.model,
    messages: turns,
    maxTokens: asked > 0 ? Math.min(Math.floor(asked), MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS,
    ...(tools ? { tools } : {}),
  };
}
