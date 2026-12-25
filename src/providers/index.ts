import { cloudflare } from "./cloudflare";
import { openrouter } from "./openrouter";
import type { Provider } from "./types";

/** The registry. A new provider is one file in this folder and one line here. */
export const PROVIDERS: Readonly<Record<string, Provider>> = {
  [cloudflare.id]: cloudflare,
  [openrouter.id]: openrouter,
};
