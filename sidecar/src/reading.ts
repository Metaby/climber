/**
 * What the model is reading, for the status line. To the engine everything is "the prompt", and it
 * reports only token counts. Climber knows which part of the request is new since the model's last
 * reply (a file, a command's output, a message); how much the engine still had cached tells whether
 * it reads just that part or the conversation again (after a restart or a model switch).
 */
import { contentText, type ChatMessage, type PromptProgress } from "./llm.js";

/** Messages with the role "user" that Climber writes itself start with one of these. */
export const MARK = {
  wake: "[Notification from your timers/watchers or background subagents — not typed by the user]",
  check: "[Automatic check of the user after your work, not typed by the user. It failed; fix the cause, then finish:]",
  image: "[Screenshot(s) from the tool call above — not typed by the user]",
  resume: "[Climber: the user pressed Resume; go on with the task.]",
};

/** Rough token count of a request (about 3.5 characters per token; images about 1000 each). */
export function approxTokens(messages: ChatMessage[], tools: unknown): number {
  let chars = JSON.stringify(tools ?? []).length, images = 0;
  for (const m of messages) {
    if (typeof m.content === "string") chars += m.content.length;
    else if (Array.isArray(m.content)) for (const p of m.content) { if (p.type === "text") chars += p.text.length; else images++; }
    if (m.role === "assistant" && m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.round(chars / 3.5) + images * 1000;
}

/** Tool results by what they are; the others are "the tool result". */
const RESULTS: Record<string, string> = {
  run_shell: "the command output", list_dir: "the folder listing", find_files: "the search results", search: "the search results",
  web_search: "the search results", knowledge_search: "the search results", fetch_url: "the web page", knowledge_read_page: "the knowledge page",
  load_skill: "the skill", spawn_subagent: "the subagent's report", read_chat: "the chat",
};

/** What the engine reads ("agent.ts", "3 files", "the conversation", …), or null when that is not clear. */
export function readingWhat(messages: ChatMessage[], p: PromptProgress, subagent = false): string | null {
  const toRead = p.total - p.cached;
  if (toRead <= 0) return null;
  const last = messages.map((m) => m.role).lastIndexOf("assistant");
  const fresh = messages.slice(last + 1).filter((m) => m.role !== "system");
  const freshTokens = approxTokens(fresh, null);
  // The counts are estimates, so only clear cases get a name.
  if (freshTokens * 2 >= toRead) return nameOf(fresh, messages[last], subagent);
  // The model's last reply can be read again too: it is sent back without its thinking.
  const reply = last >= 0 ? approxTokens([messages[last]], null) : 0;
  return last >= 0 && toRead > (freshTokens + reply) * 2 + 2000 ? "the conversation" : null;
}

/** The name of the new messages, if nearly all of their text is of one kind. */
function nameOf(fresh: ChatMessage[], reply: ChatMessage | undefined, subagent: boolean): string | null {
  const calls = new Map((reply?.role === "assistant" ? reply.tool_calls ?? [] : []).map((c) => [c.id, c.function]));
  const kinds = new Map<string, number>(), files = new Set<string>();
  let all = 0;
  for (const m of fresh) {
    let kind = "";
    if (m.role === "tool") {
      const call = calls.get(m.tool_call_id);
      const path = call?.name === "read_file" ? pathOf(call.arguments) : "";
      if (path) files.add(path);
      kind = path ? "files" : RESULTS[call?.name ?? ""] ?? "the tool result";
    } else if (m.role === "user") kind = messageKind(contentText(m.content), subagent);
    const n = approxTokens([m], null);
    all += n;
    kinds.set(kind, (kinds.get(kind) ?? 0) + n);
  }
  const [kind, n] = [...kinds].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  if (!kind || n < all * 0.8) return null;
  if (kind !== "files") return kind;
  return files.size > 1 ? `${files.size} files` : [...files][0].split(/[\\/]/).pop()!.slice(0, 60);
}

function messageKind(text: string, subagent: boolean): string {
  if (text.includes(MARK.wake)) return "the notification";
  if (text.includes(MARK.check)) return "the check's output";
  if (text.startsWith(MARK.image)) return "the image";
  if (text.endsWith(MARK.resume)) return "";
  return subagent ? "the task" : "your message";
}

function pathOf(args: string): string {
  try { return String(JSON.parse(args).path ?? "").replace(/[\\/]+$/, ""); } catch { return ""; }
}
