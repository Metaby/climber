// Climber device PWA: a pure endpoint (spec). Talks to the workstation relay
// over /phone-ws with its paired-device secret; the relay forwards requests to
// the laptop sidecar and broadcasts session events. When the laptop is offline,
// sessions can still be read from the workstation history.
(function () {
  "use strict";
  const relayHttp = localStorage.getItem("climber.relay") || (location.protocol.startsWith("http") ? location.origin : "http://localhost:8787");
  const relayWs = relayHttp.replace(/^http/, "ws") + "/phone-ws";
  const $ = (id) => document.getElementById(id);

  let socket = null;
  let seq = 0;
  let sidecarOnline = false;
  // Chat named by a tapped notification (?session=… when the app was closed); opened on connect.
  let openRequested = new URLSearchParams(location.search).get("session");
  if (openRequested) history.replaceState(null, "", location.pathname + location.hash);
  let relayOk = false;
  const pending = new Map();
  const secret = () => localStorage.getItem("climber.device") || "";

  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      if (!socket || socket.readyState !== 1) return reject(new Error("not connected to the relay"));
      const requestId = `p${Date.now().toString(36)}-${++seq}`;
      // Switching models loads a new engine (minutes); everything else answers quickly.
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error("no answer from the laptop")); }, method === "model/switch" ? 20 * 60000 : 60000);
      pending.set(requestId, { resolve, reject, timer });
      socket.send(JSON.stringify({ type: "phone-request", requestId, method, params: params || {} }));
    });
  }

  const relayGet = (path) => fetch(relayHttp + path, { headers: { "x-climber-device": secret() } }).then((r) => {
    if (r.status === 401) { unpaired("This device is no longer paired."); throw new Error("not paired"); }
    if (!r.ok) throw new Error(`relay ${r.status}`);
    return r.json();
  });

  const ui = ClimberChat.create($("app"), {
    kind: "phone",
    rpc,
    // Pictures of chats come from the workstation's copy (also while the laptop is offline).
    pictureUrl: async (ref) => {
      const r = await fetch(`${relayHttp}/history/blob/${encodeURIComponent(ref.hash)}`, { headers: { "x-climber-device": secret() } });
      if (!r.ok) throw new Error(`relay ${r.status}`);
      return URL.createObjectURL(await r.blob());
    },
    // A chat as the workstation has it (a subagent's, while the laptop is offline).
    savedChat: (id) => relayGet(`/history/${encodeURIComponent(id)}`),
    onLogo: openDrawer,
    onNewSession: openDrawer,
    persist: (s) => localStorage.setItem("climber.session", s.sessionId || ""),
    onCleared: () => refreshList().catch(() => {}),
    onRestored: () => refreshList().catch(() => {}),
    onModelSwitched: (r) => {
      if (document.hidden && "Notification" in window && Notification.permission === "granted") {
        navigator.serviceWorker?.ready.then((reg) => reg.showNotification(r.ok ? "Climber: model switched" : "Climber: model switch problem", { body: r.ok ? `Now using ${r.model}.` : `${r.model}: the test failed.`, tag: "model-switch" }));
      }
    },
    onMeta: (m) => { document.title = m ? `${m.title} · Climber` : "Climber"; },
    onApproval: (ap, meta) => {
      if (document.hidden && "Notification" in window && Notification.permission === "granted") {
        navigator.serviceWorker?.ready.then((reg) => reg.showNotification("Climber: approval needed", { body: `${meta ? meta.title + ": " : ""}${ap.summary}`, tag: ap.id }));
      }
    },
  });
  $("dlogo").innerHTML = ClimberChat.LOGO;

  // Notifications go away once the app is open (you are looking at it) or the item is answered.
  function closeNotifications(tag) {
    navigator.serviceWorker?.ready
      .then((reg) => reg.getNotifications(tag ? { tag } : undefined))
      .then((ns) => ns.forEach((n) => n.close()))
      .catch(() => {});
  }
  closeNotifications();
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") closeNotifications(); });

  // ---- pairing
  function unpaired(reason) {
    localStorage.removeItem("climber.device");
    $("pair").classList.add("show");
    $("pair-why").textContent = reason || "";
    if (socket) { try { socket.close(); } catch { /* closed */ } }
  }

  async function redeemFromHash() {
    const m = /[#&]pair=([0-9a-f]+)/i.exec(location.hash);
    if (!m) return;
    history.replaceState(null, "", location.pathname + location.search);
    const name = (navigator.userAgentData && navigator.userAgentData.platform) || (/(iPhone|iPad|Android|Windows|Mac)/.exec(navigator.userAgent) || ["browser"])[0];
    const res = await fetch(relayHttp + "/pair/redeem", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: m[1], name: `${name} (${new Date().toLocaleDateString()})` }) }).catch(() => null);
    const body = res ? await res.json().catch(() => ({})) : {};
    if (!res || !res.ok || !body.secret) { unpaired(body.error || "Pairing failed. Create a new code in VS Code."); return; }
    localStorage.setItem("climber.device", body.secret);
    $("pair").classList.remove("show");
  }

  // ---- connection
  function setOnline() {
    ui.setConnection(relayOk && sidecarOnline, !relayOk ? "relay offline" : sidecarOnline ? "laptop online" : "laptop offline");
    $("foot").textContent = !relayOk ? "relay: offline, reconnecting…" : sidecarOnline ? (noEditor ? "laptop: online, but no VS Code window is connected" : laptopOlder ? "laptop: online, but an older Climber — update the VS Code extension for all features" : "laptop: online") : "laptop: offline — showing the workstation history (read-only)";
  }

  // Wire protocol (keep in sync with sidecar/src/protocol.ts).
  const PROTOCOL = 3;
  let laptopOlder = false;
  let noEditor = false;

  function outdated() {
    $("foot").textContent = "";
    const b = document.createElement("button"); b.className = "reload"; b.textContent = "This app is outdated — tap to reload";
    b.onclick = () => location.reload();
    $("foot").appendChild(b);
    ui.setConnection(false, "app outdated");
    ui.notice("This copy of the app is outdated. Reload it (or close and reopen the app) to get the current version.", "warn");
  }

  function connect() {
    if (!secret()) { unpaired(); return; }
    socket = new WebSocket(`${relayWs}?device=${encodeURIComponent(secret())}&proto=${PROTOCOL}`);
    socket.addEventListener("open", () => { relayOk = true; setOnline(); });
    socket.addEventListener("close", (e) => {
      relayOk = false; sidecarOnline = false; setOnline();
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error("connection lost")); }
      pending.clear();
      if (e.code === 4401) { unpaired("This device is not paired (or was unpaired in VS Code)."); return; }
      if (e.code === 4426) { outdated(); return; }
      setTimeout(connect, 2500);
    });
    socket.addEventListener("message", (e) => {
      let msg; try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.type === "phone-result") {
        const p = pending.get(msg.requestId); if (!p) return;
        pending.delete(msg.requestId); clearTimeout(p.timer);
        msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result);
      } else if (msg.type === "event") {
        ui.event(msg.sessionId, msg.event);
        if (msg.event.type === "approval-done") closeNotifications(msg.event.id);
        if (msg.event.type === "item" && msg.event.item && msg.event.item.kind === "question" && msg.event.item.answer !== undefined) closeNotifications(msg.event.item.id);
        if (msg.event.type === "meta" || msg.event.type === "turn-end" || msg.event.type === "approval" || msg.event.type === "approval-done"
          || (msg.event.type === "item" && msg.event.item && (msg.event.item.kind === "question" || msg.event.item.name === "status_timer"))
          || (msg.event.type === "panel" && $("drawer").classList.contains("open"))) refreshList();
      } else if (msg.type === "sidecar") {
        const was = sidecarOnline;
        sidecarOnline = !!msg.online;
        laptopOlder = sidecarOnline && typeof msg.protocol === "number" && msg.protocol < PROTOCOL;
        setOnline();
        if (sidecarOnline && !was) resume();
        if (!sidecarOnline && was) refreshList();
      } else if (msg.type === "phone-hello") {
        void enablePush();
      }
    });
  }

  async function resume() {
    // A tapped notification names its chat (?session=…, or a message from the service worker).
    const fromNote = openRequested; openRequested = null;
    const want = fromNote || ui.sessionId || localStorage.getItem("climber.session");
    await refreshList();
    if (want) ui.open(want).catch(() => openHistory(want).catch(() => ui.open(null)));
  }

  async function openHistory(id) {
    const data = await relayGet(`/history/${encodeURIComponent(id)}`);
    ui.openSnapshot(data, sidecarOnline ? "Read-only copy from the workstation" : "Read-only: the laptop is offline");
  }

  // ---- drawer
  function item(title, sub, cls, onclick, actions) {
    const it = document.createElement("div"); it.className = "item " + (cls || "");
    const main = document.createElement("div"); main.className = "main";
    const t = document.createElement("div"); t.className = "t"; t.textContent = title;
    const s = document.createElement("div"); s.className = "s"; s.textContent = sub;
    main.append(t, s); main.onclick = onclick;
    it.appendChild(main);
    if (actions && actions.length) {
      const more = document.createElement("button"); more.className = "more"; more.textContent = "⋯"; more.title = "Archive or delete";
      const bar = document.createElement("div"); bar.className = "acts";
      for (const [label, cls2, fn] of actions) {
        const b = document.createElement("button"); b.className = "c-btn " + cls2; b.textContent = label;
        b.onclick = async (e) => { e.stopPropagation(); try { await fn(); } catch (err) { ui.notice(String(err.message || err), "error"); } refreshList(); };
        bar.appendChild(b);
      }
      more.onclick = (e) => { e.stopPropagation(); it.classList.toggle("acting"); };
      it.append(more, bar);
    }
    return it;
  }

  async function archiveChat(s) {
    await rpc("session/archive", { sessionId: s.id });
    if (ui.sessionId === s.id) ui.open(null);
  }
  async function renameChat(s) {
    const title = (prompt("New title for this chat:", s.title) || "").trim();
    if (title && title !== s.title) await rpc("session/rename", { sessionId: s.id, title: title.slice(0, 80) });
  }
  async function restoreChat(s) {
    await rpc("session/restore", { sessionId: s.id });
    closeDrawer();
    await ui.open(s.id);
  }
  async function deleteChat(s) {
    if (!confirm(`Delete "${s.title}" for good? Its messages are removed from the laptop and the workstation.`)) return;
    await rpc("session/delete", { sessionId: s.id });
    if (ui.sessionId === s.id) ui.open(null);
  }
  const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: "short", timeStyle: "short" });

  let listGen = 0;
  async function refreshList() {
    const gen = ++listGen;
    const list = document.createElement("div");
    const commit = () => { if (gen === listGen) $("list").replaceChildren(...list.childNodes); };
    if (!sidecarOnline) {
      const r = await relayGet("/history").catch(() => ({ sessions: [] }));
      const head = document.createElement("div"); head.className = "ws"; head.textContent = "Workstation history (read-only)";
      list.appendChild(head);
      for (const s of r.sessions.slice(0, 60)) {
        list.appendChild(item(s.title, `${s.workspace_root.split(/[\\/]/).pop()} · ${when(s.updated_ms)}${s.archived ? " · archived" : ""}`, s.id === ui.sessionId ? "sel" : "",
          () => { closeDrawer(); openHistory(s.id).catch((e) => ui.notice(String(e.message || e), "error")); }));
      }
      if (!r.sessions.length) list.appendChild(Object.assign(document.createElement("div"), { className: "ws", textContent: "No history yet." }));
      commit();
      return;
    }
    const [{ sessions }, wsInfo, archived, status] = await Promise.all([
      rpc("session/list", {}), rpc("workspaces/list", {}), rpc("session/list", { archivedOnly: true }).catch(() => ({ sessions: [] })),
      rpc("status/overview", {}).catch(() => ({ sessions: [] })),
    ]).catch(() => [{ sessions: [] }, { workspaces: [] }, { sessions: [] }, { sessions: [] }]);
    const workspaces = wsInfo.workspaces || [];
    // Laptop online but no VS Code window connected: nothing can start or continue; say why.
    noEditor = wsInfo.editors === 0 && !wsInfo.runWithoutVsCode;
    const noFolder = !noEditor && wsInfo.editors > 0 && !workspaces.length && !wsInfo.runWithoutVsCode;
    setOnline();
    if (noEditor || noFolder) {
      const note = document.createElement("div"); note.className = "ws warn";
      note.textContent = noEditor
        ? "No VS Code window is connected on the laptop. Open VS Code there (or run \u201cDeveloper: Reload Window\u201d) to start or continue chats; until then chats are read-only."
        : `${wsInfo.editors} VS Code window(s) are connected, but none has a project folder open (windows showing single files don't count). Open the folder in VS Code, or reload its window, to start or continue chats.`;
      list.appendChild(note);
    }
    // Status of all chats: latest status entry, running status timers (like VS Code's Status view).
    if (status.sessions.length) {
      const head = document.createElement("div"); head.className = "ws"; head.textContent = "Status";
      list.appendChild(head);
      const hm = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      for (const s of status.sessions.slice(0, 8)) {
        const last = s.entries[s.entries.length - 1];
        const label = last ? last.phase : s.timers.length ? `⏰ ${s.timers[0].label || "timer"}` : "";
        const it = item(s.title, (label ? label + " · " : "") + (last ? `${last.text} · ${hm(last.at)}` : "waiting for the first check"), "status" + (s.waiting ? " waiting" : "") + (s.timers.length ? " live" : ""),
          () => { closeDrawer(); ui.open(s.id).catch((e) => ui.notice(String(e.message || e), "error")); });
        if (last && typeof last.progress === "number") {
          const bar = document.createElement("div"); bar.className = "pbar"; const fill = document.createElement("div"); fill.style.width = Math.max(1, Math.min(100, last.progress)) + "%";
          bar.appendChild(fill); it.querySelector(".main").appendChild(bar);
        }
        list.appendChild(it);
      }
    }
    const groups = new Map();
    for (const w of workspaces) groups.set(w.toLowerCase(), { root: w, open: true, items: [] });
    for (const s of sessions) {
      const k = s.workspaceRoot.toLowerCase();
      if (!groups.has(k)) groups.set(k, { root: s.workspaceRoot, open: s.open, items: [] });
      groups.get(k).items.push(s);
    }
    for (const g of [...groups.values()].sort((a, b) => Number(b.open) - Number(a.open))) {
      const head = document.createElement("div"); head.className = "ws";
      const name = document.createElement("span"); name.className = "name"; name.textContent = g.root.split(/[\\/]/).pop() + (g.open ? "" : " (closed)"); name.title = g.root;
      head.appendChild(name);
      if (g.open) {
        const nb = document.createElement("button"); nb.className = "c-btn"; nb.textContent = "+ New";
        nb.onclick = async () => {
          try { const r = await rpc("session/new", { workspaceRoot: g.root }); closeDrawer(); await ui.open(r.session.id); ui.focus(); refreshList(); }
          catch (e) { ui.notice(String(e.message || e), "error"); }
        };
        head.appendChild(nb);
      }
      list.appendChild(head);
      for (const s of g.items.slice(0, 30)) {
        const state = s.waiting === "approval" ? "● waiting for approval · " : s.waiting === "question" ? "? question for you · " : s.busy ? "● working · " : "";
        list.appendChild(item(s.title, state + when(s.updatedAtMs), (s.id === ui.sessionId ? "sel " : "") + (s.waiting ? "waiting" : s.busy ? "busy" : ""),
          () => { closeDrawer(); ui.open(s.id).catch((e) => ui.notice(String(e.message || e), "error")); },
          [["Rename", "", () => renameChat(s)], ["Archive", "", () => archiveChat(s)], ["Delete", "danger", () => deleteChat(s)]]));
      }
    }
    if (archived.sessions.length) {
      const det = document.createElement("details"); det.className = "arch";
      det.open = !!document.querySelector("#list details.arch[open]");   // keep it expanded across refreshes
      const sum = document.createElement("summary"); sum.textContent = `Archived (${archived.sessions.length})`;
      det.appendChild(sum);
      for (const s of archived.sessions.slice(0, 40)) det.appendChild(item(s.title, `${s.workspaceRoot.split(/[\\/]/).pop()} · ${when(s.updatedAtMs)}`, "", () => { closeDrawer(); ui.open(s.id).catch((e) => ui.notice(String(e.message || e), "error")); },
        [["Restore", "", () => restoreChat(s)], ["Delete", "danger", () => deleteChat(s)]]));
      list.appendChild(det);
    }
    const waiting = sessions.filter((s) => s.waiting);
    ui.setBadge(waiting.length, waiting.map((s) => `${s.title}: ${s.waiting === "approval" ? "waiting for approval" : "question for you"}`).join("; "));
    if (!groups.size) list.appendChild(Object.assign(document.createElement("div"), { className: "ws", textContent: "No sessions yet. Open a workspace in VS Code." }));
    commit();
  }

  function openDrawer() {
    $("drawer").classList.add("open"); $("scrim").classList.add("show");
    refreshList().catch(() => {});
    if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().then(() => enablePush()).catch(() => {});
  }
  function closeDrawer() { $("drawer").classList.remove("open"); $("scrim").classList.remove("show"); }
  $("scrim").onclick = closeDrawer;
  // Climber's config files: the relay's works with the laptop offline too (the relay answers it).
  for (const which of ["local", "relay"]) {
    $("cfg-" + which).onclick = () => { closeDrawer(); ui.configEditor(which).catch((e) => ui.notice(String(e.message || e), "error")); };
  }

  // ---- Web Push (VAPID key from the relay; approvals arrive as notifications)
  async function enablePush() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || Notification.permission !== "granted") return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await fetch(relayHttp + "/vapid").then((r) => r.json());
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
      let sub = await reg.pushManager.getSubscription();
      if (sub && sub.options && sub.options.applicationServerKey) {
        const cur = new Uint8Array(sub.options.applicationServerKey);
        if (cur.length !== key.length || cur.some((b, i) => b !== key[i])) { await sub.unsubscribe(); sub = null; }
      }
      sub = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await fetch(relayHttp + "/push/subscribe", { method: "POST", headers: { "content-type": "application/json", "x-climber-device": secret() }, body: JSON.stringify(sub) });
    } catch { /* push unavailable (e.g. iOS outside the installed app) */ }
  }

  navigator.serviceWorker?.addEventListener("message", (e) => {
    if (e.data && e.data.type === "open-session" && e.data.sessionId) openFromNotification(e.data.sessionId);
  });
  function openFromNotification(id) {
    closeDrawer();
    if (!sidecarOnline) { openRequested = id; return; } // opened once the laptop is connected
    ui.open(id).catch(() => openHistory(id).catch(() => {}));
  }

  // A pairing link opened in a tab that already shows Climber only changes the hash.
  window.addEventListener("hashchange", () => {
    if (!/[#&]pair=/.test(location.hash)) return;
    redeemFromHash().then(() => { if (secret()) { if (socket) try { socket.close(); } catch { /* closed */ } connect(); } });
  });

  redeemFromHash().finally(() => { if (secret()) { $("pair").classList.remove("show"); connect(); } else unpaired(); });
})();
