/**
 * OpenAI-compatible chat client for the workstation engines (llama.cpp
 * llama-server with --jinja): streaming, native `tools`, reasoning stream
 * (`reasoning_content`) and llama.cpp `timings` for tok/s.
 */

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface StreamResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  /** Prompt tokens of this request (= context in use before the answer). */
  promptTokens: number;
  completionTokens: number;
  tokPerSec: number | null;
}

/** How far the engine is with reading the prompt, in tokens. `cached` ones it still had from an earlier request. */
export interface PromptProgress { total: number; cached: number; processed: number; ms: number }

export interface StreamHandlers {
  /** The engine started reading the prompt (nothing processed yet) or got further; only engines with `promptProgress`. */
  onPrompt?: (p: PromptProgress) => void;
  onContent?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onToolCallStart?: (name: string) => void;
  /** Live generation speed while streaming (about once a second): tokens so far and tokens/s. */
  onProgress?: (tokens: number, tokPerSec: number) => void;
}

export interface ModelInfo {
  baseUrl: string;
  id: string;
  contextSize: number;
  vision: boolean;
  /** The engine reports how far it is with reading the prompt when asked to (llama.cpp's `return_progress`). */
  promptProgress?: boolean;
  /** Extra request headers (relay key, API key). */
  headers?: Record<string, string>;
  /** Gateway engine name/label and its per-model settings, when served through a relay. */
  name?: string;
  label?: string;
  compactionPct?: number;
  maxParallelSubagents?: number;
  /** While subagents run: "wait" (default) for their reports, or "continue" and get them later. */
  subagentMode?: "wait" | "continue";
  /** Thinking levels the relay offers for this engine (from its config), and the default. */
  thinking?: { levels: string[]; default: string };
}

/** Per-request options: the chat's thinking level (the relay turns it into the engine's request fields). */
export interface StreamOptions { thinking?: string }

export interface Endpoint { url: string; headers?: Record<string, string>; }

/** Text of a message content (images become a placeholder). */
export function contentText(c: string | ContentPart[] | null | undefined): string {
  if (c == null) return "";
  if (typeof c === "string") return c;
  return c.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
}

export interface Llm {
  readonly info: ModelInfo;
  stream(messages: ChatMessage[], tools: ToolSpec[], handlers: StreamHandlers, signal?: AbortSignal, opts?: StreamOptions): Promise<StreamResult>;
  complete(messages: ChatMessage[], signal?: AbortSignal): Promise<string>;
}

export class HttpLlm implements Llm {
  constructor(public readonly info: ModelInfo, private readonly fetchFn: typeof fetch = fetch) {}

  async stream(messages: ChatMessage[], tools: ToolSpec[], h: StreamHandlers, signal?: AbortSignal, opts?: StreamOptions): Promise<StreamResult> {
    const res = await this.fetchFn(`${this.info.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.info.headers, ...(opts?.thinking ? { "x-climber-thinking": opts.thinking } : {}) },
      body: JSON.stringify({
        model: this.info.id,
        messages,
        tools: tools.length ? tools : undefined,
        stream: true,
        stream_options: { include_usage: true },
        ...(this.info.promptProgress ? { return_progress: true } : {}),
      }),
      signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      throw new Error(`model ${res.status}: ${text.slice(0, 300)}`);
    }

    const out: StreamResult = {
      content: "", reasoning: "", toolCalls: [], finishReason: null,
      promptTokens: 0, completionTokens: 0, tokPerSec: null,
    };
    const calls: { id: string; name: string; args: string }[] = [];
    // Live speed: one streamed delta is about one token (llama.cpp sends one per chunk); measured
    // from the first token, so prompt processing does not count. The server's own figure replaces
    // it at the end (timings).
    let tokens = 0, firstAt = 0, lastReport = 0;
    const decoder = new TextDecoder();
    let buf = "";

    const handleData = (data: string) => {
      if (data === "[DONE]") return;
      let chunk: any;
      try { chunk = JSON.parse(data); } catch { return; }
      if (chunk.error) throw new Error(`model error: ${chunk.error.message ?? JSON.stringify(chunk.error)}`);
      const pp = chunk.prompt_progress;
      if (pp && pp.total > 0) h.onPrompt?.({ total: pp.total, cached: pp.cache ?? 0, processed: pp.processed ?? 0, ms: pp.time_ms ?? 0 });
      const choice = chunk.choices?.[0];
      const delta = choice?.delta ?? {};
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        out.reasoning += delta.reasoning_content;
        h.onReasoning?.(delta.reasoning_content);
      }
      if (typeof delta.content === "string" && delta.content) {
        out.content += delta.content;
        h.onContent?.(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? 0;
        if (!calls[i]) {
          calls[i] = { id: tc.id ?? `call_${i}_${Date.now().toString(36)}`, name: "", args: "" };
        }
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) {
          const first = !calls[i].name;
          calls[i].name += tc.function.name;
          if (first) h.onToolCallStart?.(calls[i].name);
        }
        if (tc.function?.arguments) calls[i].args += tc.function.arguments;
      }
      if (delta.reasoning_content || delta.content || delta.tool_calls?.some((tc: any) => tc.function?.arguments)) {
        const now = Date.now();
        if (!tokens++) firstAt = now;
        if (h.onProgress && tokens > 8 && now - lastReport >= 1000 && now > firstAt) {
          lastReport = now;
          h.onProgress(tokens, (tokens - 1) / ((now - firstAt) / 1000));
        }
      }
      if (choice?.finish_reason) out.finishReason = choice.finish_reason;
      if (chunk.usage) {
        out.promptTokens = chunk.usage.prompt_tokens ?? out.promptTokens;
        out.completionTokens = chunk.usage.completion_tokens ?? out.completionTokens;
      }
      if (chunk.timings) {
        out.promptTokens = (chunk.timings.prompt_n ?? 0) + (chunk.timings.cache_n ?? 0) || out.promptTokens;
        out.completionTokens = chunk.timings.predicted_n ?? out.completionTokens;
        if (typeof chunk.timings.predicted_per_second === "number") out.tokPerSec = chunk.timings.predicted_per_second;
      }
    };

    const reader = res.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.startsWith("data:")) handleData(line.slice(5).trim());
      }
    }
    if (buf.trim().startsWith("data:")) handleData(buf.trim().slice(5).trim());

    out.toolCalls = calls.filter(Boolean).map((c) => ({
      id: c.id, type: "function", function: { name: c.name, arguments: c.args || "{}" },
    }));
    return out;
  }

  async complete(messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
    const res = await this.fetchFn(`${this.info.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.info.headers },
      body: JSON.stringify({ model: this.info.id, messages }),
      signal,
    });
    if (!res.ok) throw new Error(`model ${res.status}`);
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return body.choices?.[0]?.message?.content ?? "";
  }
}

/**
 * Find the engine the workstation currently serves (G6: Climber lists exactly
 * what the workstation provides). Probes candidate base URLs in order and
 * reads model id, context size and vision from /v1/models and llama.cpp /props.
 */
export async function discoverModel(candidates: (string | Endpoint)[], fetchFn: typeof fetch = fetch): Promise<ModelInfo | null> {
  for (const c of candidates) {
    const baseUrl = (typeof c === "string" ? c : c.url).replace(/\/+$/, "");
    const headers = typeof c === "string" ? undefined : c.headers;
    try {
      const res = await fetchFn(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(3000) });
      if (!res.ok) continue;
      const body = (await res.json()) as { data?: { id: string }[]; models?: { name?: string; model?: string }[] };
      const id = body.data?.[0]?.id ?? body.models?.[0]?.model ?? body.models?.[0]?.name;
      if (!id) continue;
      let contextSize = Number(process.env.CLIMBER_CONTEXT_SIZE ?? 0) || 0;
      let vision = false, promptProgress = false;
      try {
        const props = await fetchFn(`${baseUrl.replace(/\/v1$/, "")}/props`, { headers, signal: AbortSignal.timeout(3000) });
        if (props.ok) {
          const p = (await props.json()) as { default_generation_settings?: { n_ctx?: number }; n_ctx?: number; modalities?: { vision?: boolean } };
          contextSize = contextSize || p.default_generation_settings?.n_ctx || p.n_ctx || 0;
          vision = Boolean(p.modalities?.vision);
          promptProgress = !!p.default_generation_settings; // llama.cpp; others may refuse request fields they don't know
        }
      } catch { /* not llama.cpp: keep defaults */ }
      return { baseUrl, id, contextSize: contextSize || 32_768, vision, promptProgress, headers };
    } catch { /* engine down: try next */ }
  }
  return null;
}
