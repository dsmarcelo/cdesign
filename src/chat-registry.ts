import { codex, type Provider } from "./chat-providers";
import { claude } from "./chat-claude";
import { antigravity } from "./chat-acp";

/** Order is the order of the provider selector. */
export const PROVIDERS: Record<string, Provider> = { codex, claude, antigravity };
