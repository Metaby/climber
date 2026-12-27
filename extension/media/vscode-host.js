// VS Code host for the shared Climber chat UI: bridges the UI's rpc calls to
// the extension (which forwards an allowlisted set to the sidecar).
(function () {
  "use strict";
  const vscode = acquireVsCodeApi();
  let seq = 0;
  const pending = new Map();
  const call = (type, payload) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    vscode.postMessage(Object.assign({ type, id }, payload));
  });

  const ui = ClimberChat.create(document.getElementById("app"), {
    kind: "vscode",
    hostInfo: { name: "VS Code extension", version: document.getElementById("app").dataset.extVersion || "?" },
    // Dates and times as the system writes them (VS Code's own language may differ).
    timeFormat: (() => { try { return JSON.parse(document.getElementById("app").dataset.timeFormat || "{}"); } catch { return {}; } })(),
    rpc: (method, params) => call("rpc", { method, params: params || {} }),
    createSession: () => call("create-session", {}),
    persist: (s) => vscode.setState(s),
    openDiff: (approval) => vscode.postMessage({ type: "open-diff", approval }),
    onMeta: (meta) => vscode.postMessage({ type: "meta", meta }),
    onLogo: () => vscode.postMessage({ type: "show-sessions" }),
    onPair: () => vscode.postMessage({ type: "pair-device" }),
    openConfig: (which) => vscode.postMessage({ type: "open-config", which }),
    belayOffer: (sessionId, files, force) => vscode.postMessage({ type: "belay-offer", sessionId, files, force }),
    onModelSwitched: (r) => vscode.postMessage({ type: "model-switched", result: r }),
    onHunks: (approvalId, mask) => vscode.postMessage({ type: "hunks", approvalId, mask }),
  });

  window.addEventListener("message", (e) => {
    const m = e.data || {};
    if (m.type === "rpc-result") {
      const p = pending.get(m.id); if (!p) return;
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
    } else if (m.type === "event") {
      ui.event(m.sessionId, m.event);
    } else if (m.type === "open") {
      ui.open(m.sessionId).catch((err) => ui.notice(String(err.message || err), "error"));
    } else if (m.type === "connection") {
      ui.setConnection(m.ok, m.text);
    } else if (m.type === "hunks") {
      ui.setHunks(m.approvalId, m.mask);
    } else if (m.type === "focus") {
      ui.focus();
    }
  });

  vscode.postMessage({ type: "ready", state: vscode.getState() || {} });
})();
