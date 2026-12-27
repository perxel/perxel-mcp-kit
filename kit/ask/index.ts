// Ask as one piece, handed to the Worker by an MCP that has an `ask` block: `createWorker(config, { ask })`.
// Nothing in kit/core imports it, so an MCP without Ask does not carry the AI SDK (half of the Worker's size).
import { handleConversations, isConversationsPath } from "./conversations.js";
import { runAskCron } from "./cron.js";
import { ASK_PATHS, handleAsk } from "./handler.js";

export const ask = { paths: ASK_PATHS as readonly string[], handle: handleAsk, isConversationsPath, handleConversations, cron: runAskCron };
export type AskModule = typeof ask;
