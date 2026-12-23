import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClimberConfig } from "./config.js";
import { discoverModel, HttpLlm, type Llm } from "./llm.js";
import type { SideModel } from "./agent.js";
import type { RelayClient } from "./relayClient.js";

/**
 * How the sidecar reaches models. With a relay: through its gateway
 * (/gateway/v1, per-model settings, side model, switching), LAN URL first and
 * the public URL with the relay key as fallback. Without: the configured
 * OpenAI-compatible endpoints directly.
 */
export interface ModelAccess {
  getLlm: (fresh?: boolean) => Promise<Llm | null>;
  sideModel: () => Promise<SideModel | null>;
  models: { list: (fresh?: boolean) => Promise<unknown>; switchTo: (name: string) => Promise<{ ok: boolean; reason?: string }> };
  /** Forget cached choices (after a model switch). */
  invalidate: () => void;
}

export function modelAccess(cfg: ClimberConfig, dataDir: string, relay: RelayClient | null, log: (...a: unknown[]) => void = () => {}): ModelAccess {
  const keyFile = join(dataDir, "relay.key");
  const key = () => (existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "");
  const sideTimeout = (cfg.sideModel && cfg.sideModel.timeoutSeconds ? cfg.sideModel.timeoutSeconds : 30) * 1000;

  let base: { url: string; headers: Record<string, string>; at: number } | null = null;
  const relayBase = async (fresh = false) => {
    if (!cfg.relay) return null;
    if (!fresh && base && Date.now() - base.at < 30_000) return base;
    const options = [
      cfg.relay.url ? { url: cfg.relay.url.replace(/\/+$/, ""), headers: {} as Record<string, string> } : null,
      cfg.relay.publicUrl && key() ? { url: cfg.relay.publicUrl.replace(/\/+$/, ""), headers: { "x-climber-key": key() } } : null,
    ].filter(Boolean) as { url: string; headers: Record<string, string> }[];
    for (const o of options) {
      try {
        const r = await fetch(`${o.url}/gateway/models`, { headers: o.headers, signal: AbortSignal.timeout(3000) });
        if (r.ok) {
          if (!base || base.url !== o.url) log(`model gateway: ${o.url}`);
          base = { ...o, at: Date.now() };
          return base;
        }
      } catch { /* try the next */ }
    }
    base = null;
    return null;
  };
  const gatewayStatus = async (fresh = false): Promise<any | null> => {
    const b = await relayBase(fresh);
    if (!b) return null;
    try {
      const r = await fetch(`${b.url}/gateway/models`, { headers: b.headers, signal: AbortSignal.timeout(8000) });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  };

  let cached: { llm: Llm; at: number } | null = null;
  const getLlm = async (fresh?: boolean): Promise<Llm | null> => {
    if (!fresh && cached && Date.now() - cached.at < 15_000) return cached.llm;
    let llm: Llm | null = null;
    if (cfg.relay) {
      const b = await relayBase(fresh);
      if (b) {
        const info = await discoverModel([{ url: `${b.url}/gateway/v1`, headers: b.headers }]);
        if (info) {
          const st = await gatewayStatus();
          const e = st?.engines?.find((x: any) => x.name === st.active);
          if (e) Object.assign(info, {
            name: e.name, label: e.label, compactionPct: e.compactionPct, maxParallelSubagents: e.maxParallelSubagents,
            subagentMode: e.subagentMode === "continue" ? "continue" : "wait",
            contextSize: e.contextSize ?? info.contextSize, vision: e.vision ?? info.vision,
            ...(e.thinking?.levels?.length ? { thinking: { levels: e.thinking.levels.map(String), default: String(e.thinking.default ?? e.thinking.levels[0]) } } : {}),
          });
          llm = new HttpLlm(info);
        }
      }
    }
    if (!llm && cfg.models?.length) {
      const headers = cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : undefined;
      const info = await discoverModel(cfg.models.map((url) => ({ url, headers })));
      if (info) llm = new HttpLlm(info);
    }
    if (llm && (!cached || cached.llm.info.baseUrl !== llm.info.baseUrl || cached.llm.info.id !== llm.info.id)) {
      log(`model: ${llm.info.id} at ${llm.info.baseUrl} (${llm.info.contextSize} ctx)`);
    }
    cached = llm ? { llm, at: Date.now() } : null;
    return llm;
  };

  const sideModel = async (): Promise<SideModel | null> => {
    if (cfg.sideModel === false) return null;
    if (cfg.relay) {
      const st = await gatewayStatus();
      if (st?.side?.model && base) return { endpoint: `${base.url}/gateway/side/v1`, id: st.side.model, timeoutMs: sideTimeout, headers: base.headers };
    }
    if (cfg.sideModel && cfg.sideModel.url) {
      return { endpoint: cfg.sideModel.url, id: cfg.sideModel.model, timeoutMs: sideTimeout, headers: cfg.sideModel.apiKey ? { authorization: `Bearer ${cfg.sideModel.apiKey}` } : undefined };
    }
    return null;
  };

  const list = async (fresh?: boolean) => {
    if (cfg.relay) {
      const st = await gatewayStatus(fresh);
      if (st) return st;
    }
    // Direct endpoints: list what answers; no switching (that needs a relay with a switch hook).
    const engines = await Promise.all((cfg.models ?? []).map(async (url) => {
      const info = await discoverModel([{ url, headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : undefined }]);
      return { name: url, label: info?.id ?? url, id: info?.id ?? null, up: !!info, contextSize: info?.contextSize, vision: info?.vision };
    }));
    const active = engines.find((e) => e.up)?.name ?? null;
    return { engines: engines.map((e) => ({ ...e, active: e.name === active })), active, switching: null, canSwitch: false, side: null };
  };

  const switchTo = async (name: string) => {
    if (!relay) return { ok: false, reason: "switching models needs a Climber relay with a switch hook" };
    const r = await relay.call<{ ok: boolean; reason?: string }>("models/switch", { name }, 20 * 60_000);
    if (r.ok) { cached = null; base = null; }
    return r;
  };

  return { getLlm, sideModel, models: { list, switchTo }, invalidate: () => { cached = null; } };
}
