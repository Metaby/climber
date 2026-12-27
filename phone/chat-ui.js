/* Climber chat UI — one renderer for the VS Code chat tab and the device PWA.
 * Hosts provide a transport (`rpc`) and a few hooks; events from the sidecar
 * are fed in with `ui.event(sessionId, ev)`. All model text is rendered with
 * DOM nodes and textContent (no raw HTML). Exposes window.ClimberChat.
 * A subagent's chat opens over its parent's in a second instance of the same UI (`host.view`). */
(function () {
  "use strict";

  const LOGO = '<svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><path d="M1.5 21 8.6 7.2l3.3 5.9 2.6-4.1L22.5 21z" fill="#7fb3d5"/><path d="M8.6 7.2 10.7 11 8.9 12.6 7.4 9.6z" fill="#d9e1ea"/><path d="M14.5 9l1.6 2.6-1.3 1-1.2-1.8z" fill="#d9e1ea"/></svg>';
  const COPY_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const CHECK_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
  /** Climber release version: set by scripts/release.mjs, the same in every part of the repo. */
  const VERSION = "0.5.3";
  /** Slash commands, in the order the command list shows them. "needs": only listed where the host offers that callback. */
  const COMMANDS = [
    { name: "/clear", desc: "Archive this chat and start a fresh one in the same workspace." },
    { name: "/rename", arg: "<title>", desc: "Give this chat a new title." },
    { name: "/compact", desc: "Summarize the conversation so far to free up context." },
    { name: "/rewind", desc: "Go back to before one of your messages: the chat and, if you want, the files." },
    { name: "/model", desc: "See the available models and switch to another one." },
    { name: "/belay", desc: "Show the instructions and context files the agent has loaded." },
    { name: "/memory", desc: "View and edit the memory shared by all workspaces." },
    { name: "/config-local", desc: "View and edit the laptop's Climber config (relay, models, side model, shell, hooks)." },
    { name: "/config-relay", desc: "View and edit the relay's config on the workstation (engines, thinking levels, switch hook, MCP servers)." },
    { name: "/status", desc: "Show this chat's status history and its running status timers." },
    { name: "/timer", arg: "every 5m for 2h <task>", desc: "Repeating status check: each result goes to the status panel, not the chat. Alone: list; /timer stop <id>." },
    { name: "/watchers", desc: "List this chat's timers and watchers." },
    { name: "/hooks", desc: "Show your hooks: your own commands that run at fixed moments." },
    { name: "/audit", desc: "Show the audit log kept on the workstation." },
    { name: "/pair", needs: "onPair", desc: "Pair a phone or tablet: shows a one-time QR code and the paired devices." },
    { name: "/version", desc: "Show the version of each part of Climber and whether they match." },
    { name: "/id", desc: "Show this chat's session ID, ready to copy." },
    { name: "/think", arg: "<level>", desc: "Thinking level for this chat (the levels come from the model's config on the workstation)." },
    { name: "/auto", desc: "Auto approval: edits apply directly, the side model checks commands." },
    { name: "/scope", arg: "<project|computer>", desc: "Where the agent may work: this project (default) or the whole computer (asks first)." },
    { name: "/allowall", desc: "Allow all: nothing asks in this chat, not even commands outside the project or git push (asks first)." },
    { name: "/manual", desc: "Manual approval: every edit and command asks you first." },
  ];

  function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  /** What a row's state looks like. */
  const GLYPH = { queued: "○", running: "●", waiting: "?", ok: "✓", error: "✗", denied: "⊘" };

  // ------------------------------------------------------------ markdown
  function inline(text, parent) {
    const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\s][^*\n]*\*)|(\[[^\]\n]+\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      const t = m[0];
      if (m[1]) parent.appendChild(h("code", null, t.slice(1, -1)));
      else if (m[2] || m[3]) { const b = h("strong"); inline(t.slice(2, -2), b); parent.appendChild(b); }
      else if (m[4]) { const i = h("em"); inline(t.slice(1, -1), i); parent.appendChild(i); }
      else if (m[5]) { const a = h("a", null, t.slice(1, t.indexOf("]"))); a.href = m[6]; a.target = "_blank"; a.rel = "noopener"; parent.appendChild(a); }
      else { const a = h("a", null, t); a.href = t; a.target = "_blank"; a.rel = "noopener"; parent.appendChild(a); }
      last = m.index + t.length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function codeBlock(lang, code) {
    const box = h("div", "c-pre");
    if (lang) box.appendChild(h("div", "lang", lang));
    const pre = h("pre"); pre.appendChild(h("code", null, code)); box.appendChild(pre);
    const copy = h("button", "c-copy", "copy");
    copy.onclick = () => { navigator.clipboard?.writeText(code).then(() => { copy.textContent = "copied"; setTimeout(() => (copy.textContent = "copy"), 1200); }); };
    box.appendChild(copy);
    return box;
  }

  function markdown(src) {
    const frag = document.createDocumentFragment();
    const lines = String(src).replace(/\r\n/g, "\n").split("\n");
    let i = 0;
    const isBlockStart = (l) => /^(\s*```|#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s|>\s?|\s*\|.*\|\s*$|\s*(---|\*\*\*|___)\s*$)/.test(l);
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*```\s*([\w+#.-]*)/.exec(line);
      if (fence) {
        const buf = []; i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) buf.push(lines[i++]);
        i++;
        frag.appendChild(codeBlock(fence[1], buf.join("\n")));
        continue;
      }
      if (!line.trim()) { i++; continue; }
      const hd = /^(#{1,6})\s+(.*)$/.exec(line);
      if (hd) { const n = h("h" + Math.min(4, hd[1].length)); inline(hd[2], n); frag.appendChild(n); i++; continue; }
      if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { frag.appendChild(h("hr")); i++; continue; }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const row = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        const table = h("table"); const head = h("tr");
        for (const c of row(line)) { const th = h("th"); inline(c, th); head.appendChild(th); }
        table.appendChild(head); i += 2;
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          const tr = h("tr"); for (const c of row(lines[i])) { const td = h("td"); inline(c, td); tr.appendChild(td); }
          table.appendChild(tr); i++;
        }
        frag.appendChild(table); continue;
      }
      if (/^>\s?/.test(line)) {
        const q = h("blockquote"); const buf = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ""));
        q.appendChild(markdown(buf.join("\n"))); frag.appendChild(q); continue;
      }
      const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (li) {
        const ordered = /\d/.test(li[2]);
        const list = h(ordered ? "ol" : "ul");
        if (ordered) list.start = parseInt(li[2], 10) || 1;
        while (i < lines.length) {
          const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (!m) {
            if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && list.lastChild) { list.lastChild.appendChild(document.createTextNode(" ")); inline(lines[i].trim(), list.lastChild); i++; continue; }
            break;
          }
          const item = h("li"); inline(m[3], item); list.appendChild(item); i++;
        }
        frag.appendChild(list); continue;
      }
      const buf = [line]; i++;
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) buf.push(lines[i++]);
      const p = h("p");
      buf.forEach((l, k) => { if (k) p.appendChild(h("br")); inline(l, p); });
      frag.appendChild(p);
    }
    return frag;
  }

  function diffView(lines) {
    const box = h("div", "c-diff");
    for (const l of lines || []) {
      const row = h("div", l.t === "+" ? "add" : l.t === "-" ? "del" : l.t === "@" ? "hunk" : "", (l.t === "@" ? "" : l.t + " ") + l.s);
      box.appendChild(row);
    }
    return box;
  }

  const fmtK = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k" : String(n));

  // ------------------------------------------------------------ UI
  function create(root, host) {
    root.textContent = "";
    const header = h("div", "c-header");
    // Logo + title form one tap target that opens the sessions (drawer on the device, sidebar in VS Code).
    const brand = h("button", "c-brand"); brand.title = "Sessions";
    const logo = h("span", "c-logo"); logo.innerHTML = LOGO;
    const badge = h("span", "c-badge"); badge.hidden = true; logo.appendChild(badge);
    const title = h("span", "c-title", "Climber");
    brand.append(logo, title);
    const mode = h("button", "c-chip", "manual"); mode.title = "Approval mode: click to switch between manual and auto";
    const conn = h("div", "c-conn"); const dot = h("span", "c-dot"); const connText = h("span", null, "connecting…"); conn.append(dot, connText);
    const newBtn = h("button", "c-icon-btn", "+"); newBtn.title = "New session";
    // Scope: where the agent may work, the project folder (default) or the whole computer.
    const hostChip = h("button", "c-chip scope", "📁 project");
    const thinkChip = h("button", "c-chip think"); thinkChip.style.display = "none";
    header.append(brand, hostChip, thinkChip, mode, conn, newBtn);
    const panel = h("div", "c-panel");
    panel.onclick = () => panel.classList.toggle("open");
    const log = h("div", "c-log");
    const status = h("div", "c-status"); const spin = h("span", "c-spin"); const line = h("span", "line", ""); const metaEl = h("span", "meta", "");
    // While the model reads the prompt (all of it after a restart or a model switch): how far it is.
    const readBar = h("span", "c-read"); const readFill = h("i"); readBar.appendChild(readFill); readBar.hidden = true;
    readBar.setAttribute("role", "progressbar"); readBar.setAttribute("aria-label", "Reading the prompt");
    status.append(spin, line, readBar, metaEl);
    const ctx = h("div", "c-ctx"); const ctxFill = h("div"); ctx.appendChild(ctxFill);
    const composer = h("div", "c-composer");
    const input = h("textarea", "c-input"); input.rows = 1; input.placeholder = "Message Climber…  (/ for commands)";
    const send = h("button", "c-send", "Send");
    const suggest = h("div", "c-suggest"); suggest.setAttribute("role", "listbox"); suggest.hidden = true;
    composer.append(suggest, input, send);
    const commands = COMMANDS.filter((c) => !c.needs || host[c.needs]);
    const hint = h("button", "c-hint");
    hint.title = "Show all commands";
    hint.append(h("span", "k", "/"), h("span", null, commands.map((c) => c.name).join(" · ")));
    // While subagents work or wait: how many, and the way to their chats.
    const subBar = h("button", "c-subs"); subBar.hidden = true;
    root.append(header, panel, log, subBar, status, ctx, composer, hint);
    if (host.view) root.classList.add("c-isview"); // only the transcript and its status line

    const st = { pending: { mode: null, scope: null }, sessionId: null, meta: null, items: new Map(), approvals: new Map(), hunkMask: new Map(), panel: [], busy: false, status: null, workspaceOpen: true, readOnly: false };
    // Dates and times as the host's system writes them (VS Code passes its region settings; the
    // device's browser follows its own).
    const TF = host.timeFormat || {};
    const LOC = TF.locale ? [TF.locale] : [], H12 = typeof TF.hour12 === "boolean" ? { hour12: TF.hour12 } : {};
    const HM = { hour: "2-digit", minute: "2-digit", ...H12 };
    let renderQueued = new Set(), rafPending = false;

    function empty() {
      log.textContent = "";
      const e = h("div", "c-empty"); e.innerHTML = LOGO.replace('width="24" height="24"', 'width="56" height="56"');
      if (host.view) e.replaceChildren(...host.view.empty());
      else e.appendChild(h("div", null, host.kind === "phone" ? "Pick a session from the menu, or start one with +." : "Ask Climber to build, fix or explain something in this workspace."));
      log.appendChild(e);
    }
    empty();
    setTimeout(() => { if (!st.sessionId && !host.view) void refreshThinking(); }, 0); // new chat tab: show the levels before the first message

    const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 120;
    const scroll = (force) => { if (force || nearBottom()) requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; }); };

    function setConnection(ok, text) {
      const was = dot.classList.contains("on");
      dot.classList.toggle("on", !!ok); connText.textContent = text || (ok ? "connected" : "offline");
      conn.title = connText.textContent; // narrow screens show only the dot
      if (ok && !was && !st.sessionId) void refreshThinking(); // a new chat: levels of the current model
    }

    function setPanel(entries) {
      st.panel = entries || [];
      panel.textContent = "";
      if (!st.panel.length) { panel.style.display = "none"; return; }
      panel.style.display = "";
      const last = st.panel[st.panel.length - 1];
      const top = h("div", "top");
      top.append(h("span", "ph", last ? last.phase : "status"), h("span", "tx", last ? last.text : "no status yet"), h("span", "at", (last ? new Date(last.at).toLocaleTimeString(LOC, HM) : "")));
      panel.appendChild(top);
      if (last && typeof last.progress === "number") {
        const bar = h("div", "bar"); const fill = h("div"); fill.style.width = Math.max(1, Math.min(100, last.progress)) + "%"; bar.appendChild(fill);
        panel.appendChild(bar);
      }
      // A running status timer: the bar pulses slowly so it is not overlooked; a new result flashes once.
      updateLive();
      if (last && st.panelLastAt && last.at > st.panelLastAt) { panel.classList.remove("flash"); void panel.offsetWidth; panel.classList.add("flash"); }
      st.panelLastAt = last ? last.at : 0;
      const hist = h("div", "hist");
      for (const e of st.panel.slice(0, -1).reverse()) {
        const r = h("div", "row"); r.append(h("span", "at", new Date(e.at).toLocaleTimeString(LOC, HM)), h("span", "ph", e.phase), h("span", "tx", e.text));
        hist.appendChild(r);
      }
      panel.appendChild(hist);
    }

    function setMeta(m) {
      st.meta = m;
      title.textContent = m ? m.title : "Climber";
      renderChips();
      if (m && st.thinking && (m.thinking || null) !== st.thinking.chosen) refreshThinking();
      setPanel(st.panel);
      host.onMeta && host.onMeta(m);
    }

    const MODES = {
      manual: { label: "manual", desc: "every edit and command asks you first." },
      auto: { label: "auto", desc: "edits apply directly; the side model checks commands; anything unclear, outside the project, installs and git commit/push still ask." },
      all: { label: "allow all", desc: "nothing asks: every edit and command runs, also outside the project, installs and git commit/push. Only changes to Climber's own settings and failed hooks still ask." },
    };
    function currentMode() { const v = st.meta ? st.meta.approvalMode : st.pending.mode; return v === "auto" || v === "all" ? v : "manual"; }

    /** Approval mode and scope chips: the chat's settings, or for a new chat the ones it will start with. */
    function renderChips() {
      const m = st.meta;
      const am = currentMode();
      const computer = m ? !!m.hostAccess : !!st.pending.scope;
      mode.textContent = am === "all" ? "allow all" : am;
      mode.classList.toggle("auto", am === "auto");
      mode.classList.toggle("all", am === "all");
      mode.title = "Approval mode: " + MODES[am].desc + " Click to change.";
      hostChip.textContent = computer ? "💻 computer" : "📁 project";
      hostChip.classList.toggle("host", computer);
      hostChip.title = computer
        ? "Scope: the whole computer. The agent may read and write outside the project and its commands run without the project sandbox. Click to limit it to the project again."
        : "Scope: this project. The agent works inside the project folder. Click to allow the whole computer.";
      hostChip.style.display = st.readOnly ? "none" : "";
    }

    function setStatus(s) {
      if (s && s.model && st.thinkModel && s.model !== st.thinkModel) refreshThinking(); // another model: other levels
      if (s && s.model) st.thinkModel = s.model;
      st.status = s;
      st.busy = !!(s && s.busy);
      spin.classList.toggle("on", st.busy);
      line.textContent = st.busy ? (s.line || "working…") : (st.workspaceOpen === false && !host.view ? "This folder is not open in VS Code on the laptop — open it there (or reload its window) to continue." : "");
      const reading = st.busy && s.phase === "reading" ? s.reading : null;
      readBar.hidden = !reading;
      if (reading) {
        readFill.style.width = reading.pct + "%";
        readBar.setAttribute("aria-valuenow", String(reading.pct));
        readBar.title = `${fmtK(reading.done)} of ${fmtK(reading.total)} tokens read${reading.cached ? `; ${fmtK(reading.cached)} more were still in the model's cache` : ""}`;
      }
      const parts = [];
      // The speed of writing: not shown next to the speed of reading.
      if (s && s.tokPerSec && !(st.busy && s.phase === "reading")) parts.push(`${Math.round(s.tokPerSec)} tok/s`);
      if (s && s.ctx && s.ctx.size) parts.push(`${fmtK(s.ctx.used)} / ${fmtK(s.ctx.size)} ctx`);
      if (s && s.model) parts.push(s.model);
      metaEl.textContent = parts.join(" · ");
      const pct = s && s.ctx ? s.ctx.pct : 0;
      const thr = s && s.ctx ? s.ctx.threshold || 80 : 80;
      ctxFill.style.width = Math.max(pct, pct > 0 ? 1 : 0) + "%";
      ctxFill.style.background = pct >= thr ? "var(--danger)" : pct >= thr * 0.75 ? "var(--warn)" : "var(--ok)";
      ctx.title = `context ${pct}% (compacts at ${thr}%)`;
      updateSend();
    }
    /** While the agent works: Stop with an empty input, Steer when there is text. */
    function updateSend() {
      const stop = st.busy && !input.value.trim();
      send.textContent = stop ? "Stop" : st.busy ? "Steer" : "Send";
      send.classList.toggle("stop", stop);
      send.title = st.busy && !stop ? "Send it now: the agent reads it before its next step" : "";
    }

    // ---- items
    function renderItem(item) {
      let entry = st.items.get(item.id);
      if (!entry) {
        if (log.querySelector(".c-empty")) log.textContent = "";
        entry = { item, el: null };
        st.items.set(item.id, entry);
      } else entry.item = item;
      const old = entry.el;
      const el = build(entry);
      if (old) {
        if (old.classList.contains("open") && el.classList.contains("c-row")) el.classList.add("open");
        old.replaceWith(el);
      } else {
        // A new day (or the chat's first item): a divider with the date.
        if (item.at && dayKey(item.at) !== st.lastDay && el.className !== "c-hidden") { log.appendChild(dayDivider(item.at)); st.lastDay = dayKey(item.at); }
        log.appendChild(el);
      }
      entry.el = el;
      if (item.kind === "tool" && item.timer) updateLive();
      if (isSpawn(item)) { updateSubBar(); if (sub) sub.refresh(); }
    }
    /** The status bar pulses while this chat has a running status timer. */
    function updateLive() {
      panel.classList.toggle("live", [...st.items.values()].some((e) => e.item.kind === "tool" && e.item.timer && !e.item.timer.ended));
    }

    // ---- timestamps: time on messages, a divider when the day changes, the time on hover for rows
    const clock = (ms) => new Date(ms).toLocaleTimeString(LOC, HM);
    const fullTime = (ms) => new Date(ms).toLocaleString(LOC, { dateStyle: "medium", timeStyle: "short", ...H12 });
    const dayKey = (ms) => new Date(ms).toDateString();
    function dayDivider(ms) {
      const d = new Date(ms), today = new Date(), yesterday = new Date(Date.now() - 86_400_000);
      const label = d.toDateString() === today.toDateString() ? "Today" : d.toDateString() === yesterday.toDateString() ? "Yesterday"
        : d.toLocaleDateString(LOC, { weekday: "short", day: "numeric", month: "short", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
      return h("div", "c-day", label);
    }
    function stamp(el, ms) { if (ms) { el.dataset.time = clock(ms); el.title = fullTime(ms); } return el; }

    function build(entry) {
      const it = entry.item;
      if (it.kind === "user") {
        const u = stamp(h("div", "c-user", it.text), it.at);
        if (it.rewind && !st.readOnly) {
          const b = h("button", "c-rewind", "↶"); b.title = "Rewind to before this message"; b.setAttribute("aria-label", b.title);
          b.onclick = () => rewindDialog(it);
          u.appendChild(b);
        }
        return u;
      }
      if (it.kind === "notice") {
        const n = h("div", "c-notice " + (it.level || ""), it.text);
        // A stopped turn (an error, a possible loop): go on where it stopped, without a new message.
        if (it.action === "resume" && !st.readOnly) {
          const b = h("button", "c-notice-act", "Resume");
          b.title = "Go on where the agent stopped (no new message)";
          b.onclick = async () => {
            b.disabled = true;
            try { await host.rpc("session/resume", { sessionId: st.sessionId }); }
            catch (e) { b.disabled = false; localNotice(String(e.message || e), "error"); }
          };
          n.appendChild(b);
        }
        return n;
      }
      if (it.kind === "assistant") { const d = stamp(h("div", "c-assistant"), it.at); d.appendChild(markdown(it.text)); return d; }
      if (it.kind === "thinking") {
        const row = h("div", "c-row thinking");
        const hd = h("div", "h"); hd.append(h("span", "glyph", "✻"), h("span", "ttl", st.busy && isLast(it.id) ? "Thinking…" : "Thought"), h("span", "sum", ""));
        if (it.at) hd.title = fullTime(it.at);
        const body = h("div", "body", it.text);
        hd.onclick = () => {
          const stick = nearBottom();
          // Opened: start at the newest thought, and keep the log's end in view if it was there.
          if (row.classList.toggle("open")) requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; if (stick) log.scrollTop = log.scrollHeight; });
        };
        row.append(hd, body);
        return row;
      }
      if (it.kind === "question") return questionCard(it);
      if (it.kind === "tool" && it.name === "ask_user" && it.status !== "error") return h("div", "c-hidden");
      // Status panel writes and the call that set a timer: the panel and the timer's own row show them.
      if (it.kind === "tool" && (it.name === "update_status" || (it.name === "status_timer" && !it.timer)) && it.status === "ok") return h("div", "c-hidden");
      if (it.kind === "tool") {
        const row = h("div", "c-row " + it.status);
        const hd = h("div", "h"); hd.append(h("span", "glyph", GLYPH[it.status] || "•"), h("span", "ttl", it.title),
          h("span", "sum", it.status === "waiting" ? "waiting for approval" : it.summary || (it.status === "running" ? "running…" : "")));
        if (it.at) hd.title = fullTime(it.at);
        if (it.approvedBy === "auto" || it.approvedBy === "side-model" || it.approvedBy === "all" || it.approvedBy === "timer") {
          // Subtle mark: approved without asking (auto mode, allow all) or after the side model checked the command.
          const by = h("span", "c-by " + it.approvedBy, it.approvedBy === "auto" ? "auto-approved" : it.approvedBy === "all" ? "allowed (allow all)" : it.approvedBy === "timer" ? "approved before (timer)" : "approved by side model");
          by.title = it.approvedBy === "auto" ? "Approved automatically (auto mode)" : it.approvedBy === "all" ? "Ran without asking: this chat is in allow all mode" : it.approvedBy === "timer" ? "You approved this for an earlier check of the same timer" : "Approved by the side model (auto mode)";
          hd.appendChild(by);
        }
        if (isSpawn(it) && it.subagent && it.subagent.id) {
          const b = h("button", "c-undo", "Open"); b.title = "Open this subagent's chat";
          b.onclick = (e) => { e.stopPropagation(); openSub(it); };
          hd.appendChild(b);
        }
        if (it.timer && !it.timer.ended && !st.readOnly) {
          // A status timer's row: stop it here.
          const stop = h("button", "c-undo", "Stop"); stop.title = "Stop this timer";
          stop.onclick = async (ev) => {
            ev.stopPropagation(); stop.disabled = true;
            try { await host.rpc("watcher/cancel", { id: it.timer.id }); } catch (err) { stop.disabled = false; localNotice(String(err.message || err), "warn"); }
          };
          hd.appendChild(stop);
        }
        if (it.undo && !it.undone && it.status === "ok" && !st.readOnly) {
          const u = h("button", "c-undo", "Undo"); u.title = "Put the file back as it was before this change";
          u.onclick = async (e) => {
            e.stopPropagation(); u.disabled = true;
            try { await host.rpc("edit/undo", { sessionId: st.sessionId, itemId: it.id }); }
            catch (err) { u.disabled = false; localNotice(String(err.message || err), "warn"); }
          };
          hd.appendChild(u);
        }
        hd.onclick = () => row.classList.toggle("open");
        const body = h("div", "body");
        const ap = st.approvals.get(it.id);
        const hunked = ap && it.status === "waiting" && ap.hunks && ap.hunks.length > 1;
        // While the approval card shows the command, the row does not repeat it.
        if (it.command && it.name === "run_shell") { if (!(ap && it.status === "waiting")) body.appendChild(h("div", "out", "$ " + it.command + (it.detail ? "\n" + it.detail : ""))); }
        else if (it.diff && it.diff.length && !hunked) body.appendChild(diffView(it.diff));
        else if (it.detail) body.appendChild(h("div", "out", it.detail));
        if (it.subEdits && it.subEdits.length) {
          // A subagent's applied edits, each with its own Undo.
          const box = h("div", "c-subedits");
          box.appendChild(h("div", "lbl", "Changes by this subagent"));
          for (const e of it.subEdits) {
            const row = h("div", "e" + (e.undone ? " undone" : ""));
            row.appendChild(h("span", "s", e.summary + (e.undone ? " · undone" : "")));
            if (!e.undone && !st.readOnly) {
              const u = h("button", "c-undo", "Undo"); u.title = "Put the file back as it was before this change";
              u.onclick = async (ev) => {
                ev.stopPropagation(); u.disabled = true;
                try { await host.rpc("edit/undo", { sessionId: e.sessionId, itemId: e.itemId }); }
                catch (err) { u.disabled = false; localNotice(String(err.message || err), "warn"); }
              };
              row.appendChild(u);
            }
            box.appendChild(row);
          }
          body.appendChild(box);
        }
        // Images (attach_image, stored screenshots) are shown right away, not inside the collapsed part.
        let shot = null;
        if (it.image && /^data:image\//.test(it.image)) { // an older sidecar sends the picture inline
          shot = h("img", "c-shot"); shot.src = it.image; shot.alt = it.summary || "image"; shot.title = "Open full size";
          shot.onclick = (e) => { e.stopPropagation(); imageViewer(it.image, it.summary || ""); };
        } else if (it.imageRef && it.imageRef.hash) {
          const img = shot = h("img", "c-shot loading"); img.alt = it.summary || "image"; img.title = "Open full size";
          pictureUrl(it).then(
            (url) => { img.src = url; img.classList.remove("loading"); img.onclick = (e) => { e.stopPropagation(); imageViewer(url, it.summary || ""); }; },
            (err) => { img.replaceWith(h("div", "c-shot-missing", "Picture not available: " + (err.message || err))); },
          );
        }
        if (ap && it.status === "waiting") { body.prepend(approvalCard(ap)); row.classList.add("open"); }
        if (!body.childNodes.length) body.appendChild(h("div", "sum", it.summary || ""));
        row.append(hd);
        if (shot) row.appendChild(shot);
        row.appendChild(body);
        return row;
      }
      return h("div");
    }

    function isLast(id) { const keys = [...st.items.keys()]; return keys[keys.length - 1] === id; }

    // ---- pictures of rows: a chat carries only references; each picture is loaded once when shown.
    // The host may know a quicker source (the device: the workstation's copy, also with the laptop
    // offline); otherwise the laptop sends it (session/image).
    const pictures = new Map(); // hash → Promise<url>
    function pictureUrl(it) {
      const ref = it.imageRef;
      if (!pictures.has(ref.hash)) {
        const sid = st.sessionId;
        const p = (async () => {
          if (host.pictureUrl) { try { return await host.pictureUrl(ref); } catch { /* not there: ask the laptop */ } }
          return (await host.rpc("session/image", { sessionId: sid, itemId: it.id })).dataUrl;
        })();
        p.catch(() => pictures.delete(ref.hash)); // try again when the row is shown next time
        pictures.set(ref.hash, p);
      }
      return pictures.get(ref.hash);
    }

    /** ask_user: the agent's question with its choices as buttons (free text works too). */
    function questionCard(it) {
      const card = h("div", "c-question" + (it.answer !== undefined ? " done" : ""));
      card.appendChild(h("div", "lbl", it.answer !== undefined ? "Question" : "Climber asks"));
      const q = h("div", "q"); q.appendChild(markdown(it.text)); card.appendChild(q);
      if (it.answer !== undefined) { card.appendChild(h("div", "ans", "Answered: " + it.answer)); return card; }
      if (st.readOnly) return card;
      if (it.options && it.options.length) {
        // A stacked list of answers (full width, no button borders).
        const btns = h("div", "opts");
        it.options.forEach((o, i) => {
          const b = h("button", "opt");
          b.append(h("span", "n", String(i + 1)), h("span", "t", o));
          b.onclick = () => { if (st.busy) return; input.value = o; submit(); };
          btns.appendChild(b);
        });
        card.appendChild(btns);
      }
      card.appendChild(h("div", "hint", it.options && it.options.length ? "Tap an answer, or type your own below." : "Type your answer below."));
      return card;
    }

    function approvalCard(ap) {
      const card = h("div", "c-approval");
      card.appendChild(h("div", "q", ap.kind === "shell" ? "Run this command?" : ap.kind === "mcp" ? `${ap.title} (writes data)?` : `${ap.title}?`));
      for (const why of ap.forceManual || []) card.appendChild(h("div", "why", "⚠ " + why));
      if (ap.kind === "shell") card.appendChild(h("div", "cmd", ap.command));
      if (ap.kind === "shell" && ap.detail) card.appendChild(h("div", "cmd", ap.detail));
      if ((ap.kind === "mcp" || ap.kind === "read") && ap.detail) card.appendChild(h("div", "cmd", ap.detail));
      const hunks = ap.kind === "edit" && ap.hunks && ap.hunks.length > 1 ? ap.hunks : null;
      const btns = h("div", "btns");
      const yes = h("button", "c-btn primary", ap.kind === "shell" ? "Run" : ap.kind === "status" ? "Confirm" : ap.kind === "screenshot" ? "Capture" : ap.kind === "mcp" || ap.kind === "read" ? "Allow" : "Apply");
      const no = h("button", "c-btn danger", "Deny");
      if (hunks) {
        const mask = st.hunkMask.get(ap.id) || hunks.map(() => true);
        st.hunkMask.set(ap.id, mask);
        const oldLines = String(ap.oldContent || "").split("\n");
        const label = () => {
          const n = mask.filter(Boolean).length;
          yes.textContent = n === hunks.length ? "Apply all" : n === 0 ? "Apply (none selected)" : `Apply ${n} of ${hunks.length}`;
          yes.disabled = n === 0;
        };
        hunks.forEach((hk, k) => {
          const box = h("div", "c-hunk" + (mask[k] ? "" : " off"));
          const head = h("div", "hh");
          const tog = h("button", "tog", mask[k] ? "✓ keep" : "✗ drop");
          tog.title = "Keep or drop this change";
          tog.onclick = () => {
            mask[k] = !mask[k];
            box.classList.toggle("off", !mask[k]);
            tog.textContent = mask[k] ? "✓ keep" : "✗ drop";
            label();
            host.onHunks && host.onHunks(ap.id, mask.slice());
          };
          head.append(h("span", null, `change ${k + 1} · line ${hk.oldStart + 1}`), tog);
          const lines = [];
          for (let i = Math.max(0, hk.oldStart - 2); i < hk.oldStart; i++) lines.push({ t: " ", s: oldLines[i] });
          for (const d of hk.del) lines.push({ t: "-", s: d });
          for (const a of hk.add) lines.push({ t: "+", s: a });
          const after = hk.oldStart + hk.del.length;
          for (let i = after; i < Math.min(oldLines.length, after + 2); i++) lines.push({ t: " ", s: oldLines[i] });
          box.append(head, diffView(lines.map((l) => ({ t: l.t, s: String(l.s ?? "").replace(/\r$/, "") }))));
          card.appendChild(box);
        });
        label();
      }
      const answer = (approved) => {
        yes.disabled = no.disabled = true;
        const params = { id: ap.id, approved, contentHash: ap.contentHash, sessionId: st.sessionId };
        if (hunks && approved) params.hunks = st.hunkMask.get(ap.id);
        host.rpc("approval/respond", params).then((r) => {
          if (r && r.ok === false) { yes.disabled = no.disabled = false; card.appendChild(h("div", "why", r.reason || "rejected")); }
        }, (e) => { yes.disabled = no.disabled = false; card.appendChild(h("div", "why", String(e.message || e))); });
      };
      yes.onclick = () => answer(true); no.onclick = () => answer(false);
      btns.append(yes, no);
      if (ap.kind === "edit" && ap.path && host.openDiff) { const d = h("button", "c-btn", "Open diff"); d.onclick = () => host.openDiff(ap); btns.appendChild(d); }
      const exp = h("span", "exp"); btns.appendChild(exp);
      const tick = () => {
        const left = Math.max(0, ap.expiresAtMs - Date.now());
        exp.textContent = `expires in ${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, "0")}`;
        if (left > 0 && card.isConnected) setTimeout(tick, 1000);
      };
      setTimeout(tick, 0);
      card.appendChild(btns);
      return card;
    }

    function queueRender(id) {
      renderQueued.add(id);
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        const stick = nearBottom();
        for (const qid of renderQueued) {
          const e = st.items.get(qid);
          if (!e) continue;
          if (e.item.kind === "thinking" && e.el) {
            // Follow the generation to the end, unless the reader scrolled up inside the block.
            const b = e.el.querySelector(".body");
            const follow = b.scrollHeight - b.scrollTop - b.clientHeight < 40;
            b.textContent = e.item.text;
            if (follow) b.scrollTop = b.scrollHeight;
            continue;
          }
          renderItem(e.item);
        }
        renderQueued.clear();
        if (stick) log.scrollTop = log.scrollHeight;
      });
    }

    function refreshThinkingTitles() {
      for (const e of st.items.values()) if (e.item.kind === "thinking" && e.el) e.el.querySelector(".ttl").textContent = st.busy && isLast(e.item.id) ? "Thinking…" : "Thought";
    }

    // ---- subagents: their rows, the bar while some are active, and their own chats
    const isSpawn = (it) => it.kind === "tool" && it.name === "spawn_subagent";
    const isActive = (it) => it.status === "queued" || it.status === "running" || it.status === "waiting";
    const taskLine = (it) => ((it.subagent && it.subagent.task) || it.title).split("\n")[0];
    /** The subagents launched for the same message as this one, in launch order. */
    function subGroup(id) {
      let group = [];
      for (const { item } of st.items.values()) {
        if (item.kind === "user") { if (group.some((x) => x.id === id)) break; group = []; }
        else if (isSpawn(item)) group.push(item);
      }
      return group;
    }
    function updateSubBar() {
      const live = st.readOnly ? [] : [...st.items.values()].map((e) => e.item).filter((it) => isSpawn(it) && isActive(it));
      subBar.hidden = !live.length;
      if (!live.length) return;
      const count = (s) => live.filter((it) => it.status === s).length;
      const parts = [["running", "working"], ["waiting", "waiting for approval"], ["queued", "queued"]].filter(([s]) => count(s));
      subBar.replaceChildren(h("span", "lbl", live.length === 1 ? "Subagent" : "Subagents"), ...parts.map(([s, text]) => h("span", "n " + s, `${GLYPH[s]} ${count(s)} ${text}`)), h("span", "go", "Open"));
      subBar.title = live.map((it) => `${GLYPH[it.status]} ${taskLine(it)}`).join("\n");
      const first = live.find((it) => it.status === "waiting") || live.find((it) => it.status === "running") || live[0];
      subBar.onclick = () => openSub(first);
    }

    /**
     * A subagent's own chat over this one: everything it did, live while it works, with its approvals
     * and a Stop for it alone. Tabs lead to the others launched with it.
     */
    let sub = null;
    function openSub(item) {
      if (!item.subagent || !item.subagent.id) return;
      if (sub) { sub.show(item.id); return; }
      const ov = h("div", "c-overlay c-subov"), box = h("div", "c-sub"), head = h("div", "head"), tabs = h("div", "tabs"), body = h("div", "view");
      box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true"); box.setAttribute("aria-label", "Subagent");
      const stop = h("button", "c-btn danger", "Stop"); stop.title = "Stop this subagent only; the main agent is told";
      const close = h("button", "c-icon-btn", "×"); close.title = "Back to the chat"; close.setAttribute("aria-label", close.title);
      head.append(tabs, stop, close); box.append(head, body); ov.appendChild(box);
      const back = document.activeElement;
      let rowId = item.id, sid = null;
      const row = () => { const e = st.items.get(rowId); return e && e.item; };
      const view = create(body, {
        kind: host.kind, hostInfo: host.hostInfo, timeFormat: host.timeFormat, rpc: host.rpc, pictureUrl: host.pictureUrl, openDiff: host.openDiff,
        onHunks: (id, mask) => { setHunks(id, mask); host.onHunks && host.onHunks(id, mask); },
        view: {
          readOnly: () => st.readOnly,
          empty: () => { const it = row(); return it && it.status === "queued" ? [h("div", null, "Waiting in the queue. Its task:"), h("div", "task", it.subagent.task)] : [h("div", null, "Nothing here yet.")]; },
        },
      });
      const leave = () => { if (sid) host.rpc("session/close", { sessionId: sid }).catch(() => {}); };
      async function load() {
        const it = row();
        if (!it || !it.subagent || !it.subagent.id) { shut(); return; }
        if (sid !== it.subagent.id) leave();
        const want = sid = it.subagent.id;
        try { await view.open(want); }
        catch (e) {
          if (sid !== want) return;
          // The laptop is offline: the workstation's copy, where the host can read it.
          const saved = host.savedChat ? await host.savedChat(want).catch(() => null) : null;
          if (sid !== want) return;
          if (saved) view.openSnapshot(saved); else view.notice(String(e.message || e), "error");
        }
      }
      function refresh() {
        const it = row();
        if (!it) return;
        const group = subGroup(rowId);
        tabs.replaceChildren(...group.map((x) => {
          const t = h("button", "tab " + x.status + (x.id === rowId ? " sel" : ""));
          t.append(h("span", "glyph", GLYPH[x.status] || "•"), h("span", "t", taskLine(x)));
          t.title = `${taskLine(x)}\n${x.summary || ""}`;
          t.disabled = !(x.subagent && x.subagent.id);
          t.onclick = () => show(x.id);
          return t;
        }));
        stop.style.display = isActive(it) && !st.readOnly ? "" : "none";
        stop.textContent = it.status === "queued" ? "Remove" : "Stop";
      }
      function show(id) {
        if (id === rowId && sid) return;
        rowId = id; stop.disabled = false;
        refresh(); void load();
        const sel = tabs.querySelector(".sel"); if (sel) sel.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      const onKey = (e) => { if (e.key === "Escape" && [...document.querySelectorAll(".c-overlay")].pop() === ov) shut(); };
      function shut() {
        if (!sub) return;
        sub = null; ov.remove(); document.removeEventListener("keydown", onKey); leave();
        if (back && back.isConnected && back.focus) back.focus();
      }
      stop.onclick = async () => {
        stop.disabled = true;
        try { await host.rpc("session/cancel", { sessionId: sid }); } catch (e) { view.notice(String(e.message || e), "error"); }
        stop.disabled = false;
      };
      close.onclick = shut;
      ov.onclick = (e) => { if (e.target === ov) shut(); };
      document.addEventListener("keydown", onKey);
      document.body.appendChild(ov);
      sub = {
        show, shut, refresh, reload: () => { refresh(); void load(); }, setHunks: view.setHunks,
        event: (from, ev) => {
          if (from === sid) view.event(sid, ev);
          // Approvals come on the parent's chat; here the card sits on the call that asks.
          else if (ev.type === "approval" && ev.approval.sessionId === sid && ev.approval.subItemId) view.event(sid, { type: "approval", approval: { ...ev.approval, toolItemId: ev.approval.subItemId, title: ev.approval.title.replace(/^Subagent: /, "") } });
          else if (ev.type === "approval-done") view.event(sid, ev);
        },
      };
      show(item.id);
      close.focus();
    }

    // ---- public
    async function open(sessionId) {
      const same = sub && sessionId && sessionId === st.sessionId; // loaded again: the subagent's chat stays open
      if (sub && !same) sub.shut();
      st.sessionId = sessionId; st.items.clear(); st.approvals.clear(); st.lastDay = null;
      log.textContent = "";
      updateSubBar();
      if (!sessionId) { setMeta(null); setStatus(null); empty(); void refreshThinking(); return; }
      st.pendingThinking = null; st.pending = { mode: null, scope: null };
      // Events that come before the reply are part of it already.
      const loading = st.loading = {};
      let r;
      try { r = await host.rpc("session/open", { sessionId }); }
      finally { if (st.loading === loading) st.loading = null; }
      if (st.sessionId !== sessionId) return; // another chat was opened meanwhile
      setReadOnly(!!host.view && host.view.readOnly());
      st.workspaceOpen = r.workspaceOpen !== false;
      st.panel = r.panel || [];
      setMeta(r.session);
      if (r.session && r.session.archived) setReadOnly(true, "Archived chat: restore it to continue");
      for (const ap of r.approvals || []) st.approvals.set(ap.toolItemId, ap);
      setStatus(r.status);
      if (!r.items.length) empty();
      for (const it of r.items) renderItem(it);
      if (r.session && r.session.archived) archivedNote();
      refreshThinkingTitles();
      if (!host.view) void refreshThinking();
      scroll(true);
      host.persist && host.persist({ sessionId });
      if (same && sub) sub.reload();
      if (r.session && !r.session.archived && !host.view) void belayCheck(sessionId, r.session.workspaceRoot);
    }

    // ---- BELAY.md from other tools' instruction files (AGENTS.md, CLAUDE.md, …): the sidecar decides
    // whether to ask (once per workspace; a decline holds until those files change); asked at most once
    // per workspace while this view is open. The proposal is written outside any chat.
    const belayAsked = new Set();
    async function belayCheck(sid, root) {
      if (!root || belayAsked.has(root)) return;
      belayAsked.add(root);
      const o = await host.rpc("belay/offer", { sessionId: sid }).catch(() => null); // an older sidecar: no offer
      if (!o || !o.offer || sid !== st.sessionId) return;
      if (host.belayOffer) host.belayOffer(sid, o.files, false); else belayAsk(sid, o.files);
    }
    const listOf = (files) => files.join(", ");
    const them = (files) => files.length > 1 ? "them" : "it";

    function belayAsk(sid, files) {
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet c-ask");
      sh.append(h("h3", null, "Project instructions"),
        h("p", null, `This project has ${listOf(files)}. Climber reads ${them(files)} while there is no BELAY.md.`),
        h("p", null, `Write a BELAY.md from ${them(files)}? The model writes a proposal outside your chats; you check and edit it before anything is saved, and ${listOf(files)} ${files.length > 1 ? "stay" : "stays"}.`));
      const btns = h("div", "btns");
      const later = h("button", "c-btn", "Not now"), go = h("button", "c-btn primary", "Migrate");
      let answered = false;
      const decline = () => { if (answered) return; answered = true; ov.remove(); void host.rpc("belay/decline", { sessionId: sid }).catch(() => {}); };
      later.onclick = decline;
      go.onclick = () => { answered = true; ov.remove(); void belayEditor(sid, files); };
      ov.onclick = (e) => { if (e.target === ov) decline(); };
      btns.append(later, go); sh.appendChild(btns); ov.appendChild(sh);
      document.body.appendChild(ov);
    }

    /** The proposal: written by the model (polled), then checked and edited here; Save writes BELAY.md. */
    async function belayEditor(sid, files) {
      const ov = h("div", "c-overlay c-config-ov"); const sh = h("div", "c-sheet c-config c-belay");
      const head = h("h3", null, "BELAY.md (proposal)");
      head.appendChild(h("span", "path", "from " + listOf(files)));
      const area = h("textarea");
      area.spellcheck = false; area.disabled = true;
      area.placeholder = `Writing BELAY.md from ${listOf(files)}…`;
      const msg = h("div", "c-config-msg", `Writing BELAY.md from ${listOf(files)}… This takes a moment; your chats go on meanwhile.`);
      const say = (text, kind) => { msg.textContent = text; msg.className = "c-config-msg" + (kind ? " " + kind : ""); };
      const btns = h("div", "btns");
      const discard = h("button", "c-btn", "Cancel"), save = h("button", "c-btn primary", "Save BELAY.md");
      save.disabled = true;
      let closed = false;
      // Cancel or Discard: no BELAY.md, and no more asking until the files change (/belay offers it again).
      discard.onclick = () => { closed = true; ov.remove(); void host.rpc("belay/decline", { sessionId: sid }).catch(() => {}); };
      const doSave = async () => {
        if (save.disabled) return;
        save.disabled = true; say("Saving…", "");
        try {
          await host.rpc("belay/save", { sessionId: sid, text: area.value });
          closed = true; ov.remove();
          localNotice(`BELAY.md saved. Climber uses it from now on instead of ${listOf(files)}.`);
        } catch (e) { say(String(e.message || e), "error"); save.disabled = false; }
      };
      save.onclick = doSave;
      area.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void doSave(); }
        else if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); area.setRangeText("  ", area.selectionStart, area.selectionEnd, "end"); }
      });
      btns.append(h("span", "grow"), discard, save);
      sh.append(head, area, msg, btns); ov.appendChild(sh);
      document.body.appendChild(ov);
      try {
        let d = await host.rpc("belay/draft", { sessionId: sid, start: true });
        while (d.state === "running" && !closed) {
          await new Promise((r) => setTimeout(r, 2000));
          d = await host.rpc("belay/draft", { sessionId: sid });
        }
        if (closed) return;
        if (d.state !== "done") throw new Error(d.error || "the proposal is gone");
        area.value = d.text; area.disabled = false; save.disabled = false; discard.textContent = "Discard";
        say(`Check and edit the proposal. Save writes BELAY.md at the project root; ${listOf(files)} ${files.length > 1 ? "stay" : "stays"}.`, "");
        area.focus();
      } catch (e) { if (!closed) say(`No proposal: ${e.message || e}. Close it and try again later with /belay.`, "error"); }
    }

    function event(sessionId, ev) {
      if (sessionId !== st.sessionId) { if (sub) sub.event(sessionId, ev); return; }
      if (st.loading && !(ev.type === "meta" && ev.session && ev.session.deleted)) return;
      switch (ev.type) {
        case "item": {
          const isNew = !st.items.has(ev.item.id);
          renderItem(ev.item);
          if (isNew && ev.item.kind !== "thinking") refreshThinkingTitles();
          if (ev.item.kind === "user") scroll(true); else scroll();
          break;
        }
        case "delta": {
          const e = st.items.get(ev.id); if (!e) break;
          if (ev.field === "text") e.item.text += ev.text; else e.item.detail = (e.item.detail || "") + ev.text;
          queueRender(ev.id); break;
        }
        case "status": { const wasBusy = st.busy; setStatus(ev.status); if (wasBusy !== st.busy) refreshThinkingTitles(); break; }
        case "approval": {
          st.approvals.set(ev.approval.toolItemId, ev.approval);
          const e = st.items.get(ev.approval.toolItemId);
          if (e) renderItem(e.item);
          scroll(true);
          host.onApproval && host.onApproval(ev.approval, st.meta);
          if (sub) sub.event(sessionId, ev);
          break;
        }
        case "approval-done": {
          for (const [k, ap] of st.approvals) if (ap.id === ev.id) { st.approvals.delete(k); const e = st.items.get(k); if (e) renderItem(e.item); }
          if (sub) sub.event(sessionId, ev);
          break;
        }
        case "meta":
          if (ev.session && ev.session.deleted) { open(null); localNotice("This chat was deleted.", "warn"); host.onMeta && host.onMeta(null); break; }
          setMeta(ev.session);
          if (ev.session && ev.session.archived && !st.readOnly) { setReadOnly(true, "Archived chat: restore it to continue"); archivedNote(); }
          else if (ev.session && !ev.session.archived && st.readOnly && log.querySelector(".c-archived")) {
            // Restored (here or elsewhere): writable again.
            setReadOnly(false); log.querySelectorAll(".c-archived").forEach((n) => n.remove());
          }
          break;
        case "panel": setPanel(ev.entries); break;
        case "reset": open(sessionId).catch((e) => localNotice(String(e.message || e), "error")); break;
        case "turn-end": refreshThinkingTitles(); host.onTurnEnd && host.onTurnEnd(ev, st.meta); break;
      }
    }

    /** /model: the engines the gateway offers, which one runs, and switching (spec: Model selection). */
    /** Large "buffering" ring: 12 dots, a fading trail, turning in steps. */
    function ring() {
      const r = h("div", "c-ring");
      for (let k = 0; k < 12; k++) { const d = h("i"); d.style.transform = `rotate(${k * 30}deg)`; d.style.opacity = String((k + 1) / 12); r.appendChild(d); }
      return r;
    }

    /** Short message that is not part of any chat (e.g. after a model switch with the dialog closed). */
    function toast(text, ok) {
      const t = h("div", "c-toast" + (ok ? " ok" : " bad"), text);
      document.body.appendChild(t);
      setTimeout(() => t.classList.add("gone"), 6000);
      setTimeout(() => t.remove(), 6600);
    }

    /** /model: the engines the gateway offers, which one runs, and switching (spec: Model selection). */
    async function modelPicker() {
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet");
      sh.appendChild(h("h3", null, "Models"));
      const body = h("div", "c-models"); body.textContent = "Checking the engines…";
      const btns = h("div", "btns"); const close = h("button", "c-btn", "Close"); btns.appendChild(close);
      sh.append(body, btns); ov.appendChild(sh);
      document.body.appendChild(ov);
      let busy = false, open = true, timer = null;
      const shut = () => { if (busy) return; open = false; if (timer) clearInterval(timer); ov.remove(); };
      close.onclick = shut;
      ov.onclick = (e) => { if (e.target === ov) shut(); };
      const setBusy = (on) => { busy = on; for (const b of sh.querySelectorAll("button")) b.disabled = on; sh.classList.toggle("busy", on); };

      const switching = (label, startedAt) => {
        body.textContent = "";
        const box = h("div", "c-switching");
        const elapsed = h("div", "sub", "");
        box.append(ring(), h("div", "name", `Switching to ${label}`), h("div", "sub", "Loading the model can take a few minutes; a short test runs when it answers."), elapsed);
        body.appendChild(box);
        setBusy(true);
        if (timer) clearInterval(timer);
        const tick = () => { const s = Math.round((Date.now() - startedAt) / 1000); elapsed.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
        tick(); timer = setInterval(tick, 1000);
      };

      const finished = (r, label) => {
        if (timer) { clearInterval(timer); timer = null; }
        setBusy(false);
        const t = r.test || {};
        const name = r.model || label;
        const untested = r.ok && !r.test;   // an older sidecar does not run the quick test
        const good = r.ok && (t.ok || untested);
        const text = untested ? `Switched to ${name}.` : good ? `Switched to ${name}. Test reply "${t.reply}" in ${t.seconds} s.`
          : r.ok ? `Switched to ${name}, but the test failed: ${t.error || `unexpected reply "${t.reply}"`}`
          : `Not switched: ${r.reason}`;
        host.onModelSwitched && r.ok && host.onModelSwitched({ model: name, test: t, ok: good });
        if (!open) { toast(text, good); return; }
        body.textContent = "";
        const box = h("div", "c-switching");
        box.append(h("div", good ? "c-done" : "c-fail", good ? "✓" : "!"), h("div", "name", good ? `Now using ${name}` : r.ok ? `Switched to ${name}` : "Not switched"), h("div", "sub", text));
        body.appendChild(box);
        close.textContent = "Done";
      };

      const render = (st, msg) => {
        body.textContent = "";
        if (msg) body.appendChild(h("div", "note", msg));
        if (!st.engines.length) body.appendChild(h("div", "note", "No models are configured."));
        for (const e of st.engines) {
          const row = h("div", "row" + (e.active ? " active" : ""));
          const info = h("div", "info");
          info.append(h("div", "name", e.label || e.name), h("div", "sub",
            [e.active ? "running · in use" : e.up ? "running" : "not running", e.id, e.contextSize ? `${fmtK(e.contextSize)} context` : "", e.vision ? "vision" : ""].filter(Boolean).join(" · ")));
          row.appendChild(info);
          if (!e.active && st.canSwitch) {
            const b = h("button", "c-btn primary", "Switch");
            b.onclick = async () => {
              const label = e.label || e.name;
              switching(label, Date.now());
              const r = await host.rpc("model/switch", { name: e.name }).catch((err) => ({ ok: false, reason: String(err.message || err) }));
              if (r.ok) finished(r, label);
              else { setBusy(false); if (timer) clearInterval(timer); render(await host.rpc("model/list", { fresh: true }).catch(() => st), `Not switched: ${r.reason}`); }
            };
            row.appendChild(b);
          }
          body.appendChild(row);
        }
        if (st.engines.length && !st.canSwitch) body.appendChild(h("div", "note", "Switching needs a Climber relay with a switch hook (relay.config.json)."));
        if (st.side) body.appendChild(h("div", "note", `Side model: ${st.side.model}`));
      };

      try {
        const st = await host.rpc("model/list", { fresh: true });
        if (!st.switching) { render(st); return; }
        // A switch started elsewhere (other window, the device): wait for it, then test.
        const target = st.engines.find((x) => x.name === st.switching);
        const label = (target && (target.label || target.name)) || st.switching;
        switching(label, Date.now());
        for (;;) {
          await new Promise((r) => setTimeout(r, 4000));
          const now = await host.rpc("model/list", { fresh: true }).catch(() => null);
          if (now && !now.switching) {
            const r = await host.rpc("model/test", {}).catch((err) => ({ test: { ok: false, error: String(err.message || err) } }));
            finished({ ok: now.active === st.switching, reason: `${label} did not start`, ...r }, label);
            return;
          }
        }
      } catch (e) { setBusy(false); body.textContent = String(e.message || e); }
    }

    /** Rewind: show what would happen, then go back to before that message. */
    async function rewindDialog(it) {
      if (st.busy) { localNotice("The agent is working: wait for it, or press Stop, then rewind.", "warn"); return; }
      const sid = st.sessionId;
      let info;
      try { info = await host.rpc("session/rewindInfo", { sessionId: sid, itemId: it.id }); }
      catch (e) { localNotice(String(e.message || e), "warn"); return; }
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet c-rewinds");
      sh.appendChild(h("h3", null, "Rewind to before this message?"));
      const body = h("div", "txt");
      body.appendChild(h("div", "msg", info.text.length > 200 ? info.text.slice(0, 200) + "…" : info.text));
      body.appendChild(h("p", null, "This message and everything after it is removed from the chat for good. Its text goes back into the input."));
      const back = info.files.filter((f) => f.action !== "keep"), keep = info.files.filter((f) => f.action === "keep");
      const list = (label, rows) => { if (!rows.length) return; body.appendChild(h("div", "lbl", label)); for (const r of rows) body.appendChild(h("div", "f", r)); };
      list("Files Climber can put back", back.map((f) => f.path + (f.action === "delete" ? " (created since: deleted again)" : "")));
      list("Files that stay as they are", keep.map((f) => `${f.path}: ${f.reason}`));
      list("Commands run since then (their effects stay)", info.commands.slice(0, 8).concat(info.commands.length > 8 ? [`… and ${info.commands.length - 8} more`] : []));
      const btns = h("div", "btns");
      const shut = () => ov.remove();
      const no = h("button", "c-btn", "Cancel"); no.onclick = shut;
      const go = async (files) => {
        for (const b of btns.querySelectorAll("button")) b.disabled = true;
        try {
          const r = await host.rpc("session/rewind", { sessionId: sid, itemId: it.id, files });
          shut();
          if (st.sessionId === sid && !input.value.trim()) { input.value = r.text; autosize(); updateSend(); }
        } catch (e) { shut(); localNotice(String(e.message || e), "error"); }
      };
      btns.appendChild(no);
      const chat = h("button", "c-btn" + (back.length ? "" : " primary"), back.length ? "Chat only" : "Rewind"); chat.onclick = () => go(false);
      btns.appendChild(chat);
      if (back.length) { const both = h("button", "c-btn primary", "Chat and files"); both.onclick = () => go(true); btns.appendChild(both); }
      sh.append(body, btns); ov.appendChild(sh);
      ov.onclick = (e) => { if (e.target === ov) shut(); };
      document.body.appendChild(ov);
    }

    /** /rewind: pick one of your messages, newest first. */
    function rewindPicker() {
      const points = [...st.items.values()].map((e) => e.item).filter((i) => i.kind === "user" && i.rewind).reverse();
      if (!points.length) { localNotice("There is no message to go back to yet (chats from before this feature cannot be rewound)."); return; }
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet c-cmds");
      sh.appendChild(h("h3", null, "Rewind to before…"));
      const list = h("div", "list");
      for (const it of points) {
        const row = h("button", "row");
        row.append(h("span", "msg", it.text.replace(/\s+/g, " ").slice(0, 120)), h("span", "desc", new Date(it.at).toLocaleString(LOC, { dateStyle: "short", timeStyle: "short", ...H12 })));
        row.onclick = () => { ov.remove(); rewindDialog(it); };
        list.appendChild(row);
      }
      const btns = h("div", "btns"); const close = h("button", "c-btn", "Close"); close.onclick = () => ov.remove(); btns.appendChild(close);
      sh.append(list, btns); ov.appendChild(sh);
      ov.onclick = (e) => { if (e.target === ov) ov.remove(); };
      document.body.appendChild(ov);
    }

    // ---- thinking level (per chat; the levels come from the relay config of the current model)
    async function refreshThinking() {
      const sid = st.sessionId;
      if (st.readOnly) { st.thinking = null; thinkChip.style.display = "none"; return; }
      let t = null;
      if (sid) { try { t = await host.rpc("session/thinking", { sessionId: sid }); } catch { t = null; } }
      else {
        // A new chat exists only after its first message: offer the current model's levels now and
        // apply the choice when the chat is created.
        try {
          const m = (await host.rpc("model/info", {})).model;
          const th = m && m.thinking;
          if (th && th.levels && th.levels.length) {
            const chosen = st.pendingThinking && th.levels.includes(st.pendingThinking) ? st.pendingThinking : null;
            t = { level: chosen || th.default, levels: th.levels, default: th.default, chosen };
          }
        } catch { t = null; }
      }
      if (sid !== st.sessionId) return;
      st.thinking = t;
      if (!t || !t.levels.length) { thinkChip.style.display = "none"; return; }
      thinkChip.style.display = "";
      thinkChip.textContent = "✻ " + t.level;
      thinkChip.classList.toggle("set", !!t.chosen && t.levels.includes(t.chosen));
      thinkChip.title = `Thinking level: ${t.level}${t.chosen && t.levels.includes(t.chosen) ? "" : " (the model's default)"}. Click to change.`;
    }
    async function setThinking(level) {
      if (!st.sessionId) {
        if (level && st.thinking && !st.thinking.levels.includes(level)) { localNotice(`Unknown thinking level "${level}": this model offers ${st.thinking.levels.join(", ")}`, "error"); return; }
        st.pendingThinking = level || null; await refreshThinking(); return;
      }
      try { st.thinking = await host.rpc("session/setThinking", { sessionId: st.sessionId, level }); await refreshThinking(); }
      catch (e) { localNotice(String(e.message || e), "error"); }
    }
    /** Pick a level: the current model's levels from its config, plus "model default". */
    function thinkingPicker() {
      const t = st.thinking;
      if (!t || !t.levels.length) { localNotice("The current model has no thinking levels configured (workstation: relay config, models.engines[].thinking).", "warn"); return; }
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet c-cmds");
      sh.appendChild(h("h3", null, "Thinking level"));
      const list = h("div", "list");
      const shut = () => { ov.remove(); document.removeEventListener("keydown", onKey); };
      const onKey = (e) => { if (e.key === "Escape") shut(); };
      const chosen = t.chosen && t.levels.includes(t.chosen) ? t.chosen : null;
      const rows = [...t.levels.map((l) => [l, l === t.default ? "The model's default." : ""]), ["default", `Always the model's default (now ${t.default}), also after switching models.`]];
      for (const [l, desc] of rows) {
        const row = h("button", "row");
        const active = l === "default" ? !chosen : l === chosen;
        if (active) row.classList.add("active");
        row.append(h("span", "name", l === "default" ? "model default" : l), h("span", "desc", (desc || " ") + (active ? " (current)" : "")));
        row.onclick = () => { shut(); setThinking(l === "default" ? null : l); };
        list.appendChild(row);
      }
      const btns = h("div", "btns"); const close = h("button", "c-btn", "Close"); close.onclick = shut; btns.appendChild(close);
      sh.append(h("div", "hint", "Higher levels think longer before answering; this chat only."), list, btns); ov.appendChild(sh);
      ov.onclick = (e) => { if (e.target === ov) shut(); };
      document.addEventListener("keydown", onKey);
      document.body.appendChild(ov);
    }
    thinkChip.onclick = () => { if (!st.readOnly) refreshThinking().then(thinkingPicker); };

    /** "This chat is archived" with a Restore button (VS Code and device). */
    function archivedNote() {
      if (log.querySelector(".c-archived")) return;
      const n = localNotice("This chat is archived. ");
      n.classList.add("c-archived");
      const b = h("button", "c-btn", "Restore");
      b.onclick = async () => {
        b.disabled = true;
        try { await host.rpc("session/restore", { sessionId: st.sessionId }); await open(st.sessionId); host.onRestored && host.onRestored(st.sessionId); }
        catch (e) { b.disabled = false; localNotice(String(e.message || e), "error"); }
      };
      n.appendChild(b);
    }

    function setReadOnly(on, why) {
      st.readOnly = !!on;
      setTimeout(renderChips, 0);
      input.disabled = send.disabled = !!on;
      input.placeholder = on ? (why || "Read-only") : "Message Climber…  (/ for commands)";
    }

    /** Show a saved session without the laptop (device, from the workstation history). */
    function openSnapshot(session, why) {
      if (sub) sub.shut();
      st.sessionId = session.id; st.items.clear(); st.approvals.clear(); st.lastDay = null;
      log.textContent = "";
      st.panel = session.panel || [];
      setMeta({ id: session.id, title: session.title, approvalMode: session.approvalMode });
      setStatus(null);
      for (const it of session.items || []) renderItem(it);
      if (!(session.items || []).length) empty();
      setReadOnly(true, why || "Read-only: the laptop is offline");
      updateSubBar();
      st.thinking = null; thinkChip.style.display = "none";
      scroll(true);
    }

    function setHunks(approvalId, mask) {
      st.hunkMask.set(approvalId, mask.slice());
      for (const [k, ap] of st.approvals) if (ap.id === approvalId) { const e = st.items.get(k); if (e) renderItem(e.item); }
    }

    function localNotice(text, level) {
      if (log.querySelector(".c-empty")) log.textContent = "";
      const el = h("div", "c-notice " + (level || ""), text);
      log.appendChild(el); scroll(true);
      return el;
    }

    /** Copy to the clipboard (Clipboard API, with the old textarea trick where it is missing). */
    async function copyText(text) {
      try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back */ }
      const ta = h("textarea"); ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      let ok = false; try { ok = document.execCommand("copy"); } catch { ok = false; }
      ta.remove();
      return ok;
    }

    function copyButton(text) {
      const b = h("button", "c-copyid"); b.innerHTML = COPY_ICON; b.title = "Copy"; b.setAttribute("aria-label", "Copy");
      b.onclick = async (e) => {
        e.stopPropagation();
        const ok = await copyText(text);
        b.innerHTML = ok ? CHECK_ICON : COPY_ICON; b.classList.toggle("done", ok);
        b.title = ok ? "Copied" : "Copy failed";
        setTimeout(() => { b.innerHTML = COPY_ICON; b.classList.remove("done"); b.title = "Copy"; }, 1500);
      };
      return b;
    }

    /** An image at full size over the chat; a tap anywhere closes it. */
    function imageViewer(src, caption) {
      const ov = h("div", "c-overlay c-imgview");
      const img = h("img"); img.src = src; img.alt = caption;
      ov.appendChild(img);
      if (caption) ov.appendChild(h("div", "cap", caption));
      const shut = () => { ov.remove(); document.removeEventListener("keydown", onKey); };
      const onKey = (e) => { if (e.key === "Escape") shut(); };
      ov.onclick = shut;
      document.addEventListener("keydown", onKey);
      document.body.appendChild(ov);
    }

    /** The command list in a dialog: tap one to run it (or to type its argument). */
    function commandPalette() {
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet c-cmds");
      sh.appendChild(h("h3", null, "Commands"));
      const list = h("div", "list");
      const shut = () => { ov.remove(); document.removeEventListener("keydown", onKey); };
      const onKey = (e) => { if (e.key === "Escape") shut(); };
      const auto = st.meta && st.meta.approvalMode === "auto";
      for (const c of commands) {
        const row = h("button", "row");
        const name = h("span", "name", c.name + (c.arg ? " " + c.arg : ""));
        const active = (c.name === "/auto" && auto) || (c.name === "/manual" && st.meta && !auto);
        if (active) row.classList.add("active");
        row.append(name, h("span", "desc", c.desc + (active ? " (current)" : "")));
        row.onclick = () => {
          shut();
          if (c.arg) { input.value = c.name + " "; autosize(); input.focus(); return; }
          slash(c.name).catch((e) => localNotice(String(e.message || e), "error"));
        };
        list.appendChild(row);
      }
      const btns = h("div", "btns"); const close = h("button", "c-btn", "Close"); close.onclick = shut; btns.appendChild(close);
      sh.append(list, btns); ov.appendChild(sh);
      ov.onclick = (e) => { if (e.target === ov) shut(); };
      document.addEventListener("keydown", onKey);
      document.body.appendChild(ov);
    }
    hint.onclick = () => commandPalette();

    function sheet(titleText, content, editable, onSave, extra) {
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet");
      sh.appendChild(h("h3", null, titleText));
      const area = editable ? h("textarea") : h("pre", null, content);
      if (editable) area.value = content;
      const btns = h("div", "btns");
      // One more action next to Close (it closes the sheet first).
      if (extra) { const b = h("button", "c-btn", extra.label); b.onclick = () => { ov.remove(); extra.onClick(); }; btns.appendChild(b); }
      const close = h("button", "c-btn", editable ? "Cancel" : "Close"); close.onclick = () => ov.remove();
      btns.appendChild(close);
      if (editable) { const save = h("button", "c-btn primary", "Save"); save.onclick = async () => { await onSave(area.value); ov.remove(); }; btns.appendChild(save); }
      sh.append(area, btns); ov.appendChild(sh);
      ov.onclick = (e) => { if (e.target === ov) ov.remove(); };
      document.body.appendChild(ov);
    }

    /**
     * Full-screen editor for one of Climber's config files (the device; VS Code opens an editor tab).
     * The file comes as text with its comments; saving checks it first: a mistake keeps the editor
     * open with the reason, nothing is written.
     */
    async function configEditor(which) {
      const relayFile = which === "relay";
      let cur = await host.rpc("config/get", { which });
      let saved = cur.text;
      const ov = h("div", "c-overlay c-config-ov"); const sh = h("div", "c-sheet c-config");
      const head = h("h3", null, relayFile ? "Relay config (workstation)" : "Local config (laptop)");
      head.appendChild(h("span", "path", cur.path || ""));
      const area = h("textarea");
      area.value = cur.text || (cur.exists ? "" : "{\n}\n");
      area.spellcheck = false; area.wrap = "off";
      for (const a of ["autocapitalize", "autocomplete", "autocorrect"]) area.setAttribute(a, "off");
      const msg = h("div", "c-config-msg", relayFile
        ? "Checked before it is saved; applies once no chat is working. The old file is kept as a backup."
        : "Checked before it is saved; the laptop's sidecar restarts with it once no chat is working. The old file is kept as a backup.");
      const say = (text, kind) => { msg.textContent = text; msg.className = "c-config-msg" + (kind ? " " + kind : ""); };
      const dirty = () => area.value !== saved;
      let warned = false;
      const shut = () => {
        if (dirty() && !warned) { warned = true; say("Unsaved changes: Close again to discard them.", "warn"); return; }
        ov.remove();
      };
      const btns = h("div", "btns");
      const reload = h("button", "c-btn", "Reload");
      const close = h("button", "c-btn", "Close");
      const save = h("button", "c-btn primary", "Save");
      reload.onclick = async () => {
        if (dirty() && !warned) { warned = true; say("Unsaved changes: Reload again to discard them.", "warn"); return; }
        try { cur = await host.rpc("config/get", { which }); area.value = saved = cur.text; warned = false; say("Reloaded.", ""); }
        catch (e) { say(String(e.message || e), "error"); }
      };
      const doSave = async () => {
        if (save.disabled) return;
        save.disabled = true; say("Checking and saving…", "");
        try {
          const text = area.value;
          const r = await host.rpc("config/set", { which, text, baseHash: cur.hash });
          cur = Object.assign({}, cur, { hash: r.hash, text }); saved = text; warned = false;
          say(r.note || "Saved.", "ok");
        } catch (e) { say(String(e.message || e), "error"); }
        finally { save.disabled = false; }
      };
      save.onclick = doSave; close.onclick = shut;
      area.addEventListener("input", () => { warned = false; });
      area.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void doSave(); }
        else if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); area.setRangeText("  ", area.selectionStart, area.selectionEnd, "end"); }
        else if (e.key === "Escape") { e.preventDefault(); shut(); }
      });
      btns.append(reload, h("span", "grow"), close, save);
      sh.append(head, area, msg, btns); ov.appendChild(sh);
      ov.onclick = (e) => { if (e.target === ov) shut(); };
      document.body.appendChild(ov);
      area.focus();
    }

    async function slash(text) {
      const [cmd, ...rest] = text.trim().split(/\s+/);
      const args = rest.join(" ");
      if (host.slash && (await host.slash(cmd, args, api))) return;
      const sid = st.sessionId;
      const need = () => { if (!sid) { localNotice("No session yet — send a message first."); return false; } return true; };
      switch (cmd) {
        case "/id": {
          if (!sid) { localNotice("No session yet."); return; }
          const n = localNotice("Session ID: "); n.classList.add("c-idnote");
          n.append(h("code", null, sid), copyButton(sid));
          return;
        }
        case "/clear": {
          // Archive this chat and continue in a fresh one in the same workspace (spec).
          if (!sid) { localNotice("This is already a fresh chat."); return; }
          const r = await host.rpc("session/clear", { sessionId: sid });
          await open(r.session.id);
          host.onCleared && host.onCleared(r);
          localNotice("Fresh chat. The previous one is archived.");
          return;
        }
        case "/compact": if (!need()) return; localNotice("Compacting…"); await host.rpc("session/compact", { sessionId: sid }).catch((e) => localNotice(String(e.message || e), "error")); return;
        case "/allowall": {
          if (currentMode() === "all") { localNotice("Allow all is already on."); return; }
          confirmAll(() => localNotice("Allow all: nothing asks in this chat (except Climber's own settings and failed hooks)."));
          return;
        }
        case "/auto": {
          if (currentMode() === "auto") { localNotice("Auto approval is already on."); return; }
          confirmAuto(() => localNotice("Auto approval on: edits apply directly, commands are checked by the side model (unclear, git commit/push → you decide)."));
          return;
        }
        case "/scope": case "/host": { // /host: the old name
          const a = args.trim().toLowerCase();
          if (a && a !== "project" && a !== "computer") { localNotice("Usage: /scope project  or  /scope computer", "warn"); return; }
          toggleScope(a ? a === "computer" : undefined);
          return;
        }
        case "/manual": await applyMode("manual"); localNotice("Manual approval: every edit and command asks you first."); return;
        case "/model": { await modelPicker(); return; }
        case "/rewind": if (!need()) return; rewindPicker(); return;
        case "/hooks": {
          const r = await host.rpc("hooks/list", {});
          const rows = r.hooks.map((x) => `${x.event}\n    ${x.run}` + [["match", x.match], ["files", x.files], ["workspace", x.workspace], ["retry", x.retry]].filter(([, v]) => v).map(([k, v]) => `\n    ${k}: ${v}`).join(""));
          sheet("Hooks", (r.problems.length ? "Problems in your config:\n" + r.problems.map((p) => "  " + p).join("\n") + "\n\n" : "")
            + (rows.join("\n\n") || "No hooks are configured, so nothing extra runs.") + "\n\nHooks are set in the laptop's ~/.climber/config.json (\"Climber: Open Config\" in VS Code) and apply after \"Climber: Restart Sidecar\".", false);
          return;
        }
        case "/belay": {
          if (!need()) return;
          const r = await host.rpc("session/context", { sessionId: sid });
          // Instruction files of other tools and no BELAY.md: offer the migration again (also after a decline).
          const o = await host.rpc("belay/offer", { sessionId: sid, force: true }).catch(() => null);
          const extra = o && o.offer ? { label: "Create BELAY.md…", onClick: () => host.belayOffer ? host.belayOffer(sid, o.files, true) : belayEditor(sid, o.files) } : null;
          sheet(`Loaded context: ${r.files.length ? r.files.join(", ") : "no BELAY.md / .climber files"}`, r.systemPrompt, false, null, extra);
          return;
        }
        case "/status": {
          // The status panel's history and this chat's status timers (periodic updates are /timer).
          if (!need()) return;
          if (args.trim()) { localNotice(`Periodic updates are status timers now: /timer every ${/^\d+$/.test(args.trim()) ? args.trim() : "5"}m <what to check>. /status alone shows the status history.`, "warn"); return; }
          const w = await host.rpc("session/watchers", { sessionId: sid }).catch(() => ({ watchers: [] }));
          const timers = w.watchers.filter((x) => x.status);
          const hm = (ms) => new Date(ms).toLocaleTimeString(LOC, HM);
          const hist = st.panel.slice().reverse().map((e) => `${hm(e.at)}  ${e.phase}${e.text ? ": " + e.text : ""}`).join("\n");
          const tm = timers.map((x) => `${x.label || x.note}  every ${(x.everyMs || 60000) / 60000} min until ${hm(x.until)} · ${x.checks || 0} check(s)   (/timer stop ${x.id})`).join("\n");
          sheet("Status", (tm ? "Running timers\n" + tm + "\n\n" : "No status timers. Start one: /timer every 5m <what to check>\n\n") + (hist ? "History (newest first)\n" + hist : "No status entries yet."), false);
          return;
        }
        case "/think": {
          await refreshThinking();
          if (!args.trim()) { thinkingPicker(); return; }
          await setThinking(args.trim().toLowerCase() === "default" ? null : args.trim());
          if (st.thinking) localNotice(`Thinking level: ${st.thinking.level}${st.thinking.chosen ? "" : " (the model's default)"}.`);
          return;
        }
        case "/rename": {
          if (!need()) return;
          const title = args.trim().replace(/^["']|["']$/g, "").slice(0, 80);
          if (!title) { localNotice(`Usage: /rename New title  (now: "${(st.meta && st.meta.title) || ""}")`, "warn"); return; }
          await host.rpc("session/rename", { sessionId: sid, title });
          localNotice(`Renamed to "${title}".`);
          return;
        }
        case "/pair": {
          if (!host.onPair) { localNotice("Pairing codes come from VS Code: type /pair in a chat there, then scan the code with the new device."); return; }
          host.onPair();
          return;
        }
        case "/version": {
          const rows = [["This chat view", VERSION]];
          if (host.hostInfo) rows.push([host.hostInfo.name, host.hostInfo.version]);
          let v = null;
          try { v = await host.rpc("climber/version", {}); } catch (e) { rows.push(["Laptop (sidecar)", "unknown: " + String(e.message || e)]); }
          if (v) {
            rows.push(["Laptop (sidecar)", `${v.sidecar.version}  protocol ${v.sidecar.protocol}`]);
            rows.push(["Workstation relay", v.relay ? `${v.relay.version}  protocol ${v.relay.protocol}` : v.relayConfigured ? "not reachable" : "not configured"]);
          }
          const versions = [VERSION, host.hostInfo && host.hostInfo.version, v && v.sidecar.version, v && v.relay && v.relay.version].filter(Boolean);
          const width = Math.max(...rows.map((x) => x[0].length));
          const text = rows.map(([k, val]) => k.padEnd(width + 2) + val).join("\n") + "\n\n" +
            (new Set(versions).size > 1 ? "The parts run different versions. Update the older ones (VS Code: install the extension and reload the window; device: reload the app)."
              : `All parts run Climber ${VERSION}.`);
          sheet("Versions", text, false);
          return;
        }
        case "/timer": case "/timers": {
          if (!need()) return;
          const a = args.trim();
          const stopM = /^(stop|off|cancel)\s+(\S+)$/i.exec(a);
          if (stopM) { const ok = (await host.rpc("watcher/cancel", { id: stopM[2] })).ok; localNotice(ok ? `Timer ${stopM[2]} stopped.` : `No timer ${stopM[2]}.`, ok ? "" : "warn"); return; }
          if (!a) {
            const r = await host.rpc("session/watchers", { sessionId: sid });
            const timers = r.watchers.filter((w) => w.status);
            sheet("Status timers", timers.length ? timers.map((w) => `${w.id}  every ${(w.everyMs || 60000) / 60000} min until ${new Date(w.until).toLocaleTimeString(LOC, HM)} · ${w.checks || 0} check(s)${w.skipped ? `, ${w.skipped} skipped (chat busy)` : ""}\n    ${w.note}`).join("\n\n") + "\n\nStop one: /timer stop <id>, or Stop on its row in the chat."
              : "No status timers in this chat.\n\nStart one: /timer every 5m for 2h check the download of qwen5.gguf\n(every: at least 1 minute; for: how long, default 2 hours). Each check's one-line result goes to the status panel.", false);
            return;
          }
          // /timer every 5m [for 2h] <task>
          const m = /^every\s+(\d+(?:\.\d+)?)\s*(s|sec|m|min|h)?\s+(?:for\s+(\d+(?:\.\d+)?)\s*(m|min|h)?\s+)?([\s\S]+)$/i.exec(a);
          if (!m) { localNotice("Usage: /timer every 5m for 2h <what to check>   ·   /timer (list)   ·   /timer stop <id>", "warn"); return; }
          const toMin = (n, u) => { const v = Number(n); const unit = (u || "m").toLowerCase(); return unit.startsWith("h") ? v * 60 : unit.startsWith("s") ? v / 60 : v; };
          const every = toMin(m[1], m[2]);
          if (every < 1) localNotice("Each check is a model call, so the shortest interval is 1 minute.", "warn");
          const { timer } = await host.rpc("timer/create", { sessionId: sid, everyMinutes: Math.max(1, every), forMinutes: m[3] ? toMin(m[3], m[4]) : undefined, task: m[5].trim() });
          localNotice(`Timer ${timer.id}: every ${timer.everyMs / 60000} min until ${new Date(timer.until).toLocaleTimeString(LOC, HM)}. Results go to the status panel.`);
          return;
        }
        case "/watchers": {
          if (!need()) return;
          const r = await host.rpc("session/watchers", { sessionId: sid });
          sheet("Timers and watchers", r.watchers.length ? r.watchers.map((w) => `${w.id}  ${w.kind}  ${w.target}${w.fireAt ? "  fires " + new Date(w.fireAt).toLocaleTimeString(LOC, HM) : ""}${w.state ? "  (" + w.state + ")" : ""}\n    ${w.note}`).join("\n\n") : "None.", false);
          return;
        }
        case "/audit": {
          const r = await host.rpc("audit/list", { limit: 300 });
          sheet("Audit log (workstation)", (r.entries || []).map((e) => `${new Date(e.at_ms).toLocaleString(LOC, H12)}  ${e.kind}  ${e.detail}`).join("\n") || "Empty.", false);
          return;
        }
        case "/config-local": case "/config-relay": {
          const which = cmd === "/config-relay" ? "relay" : "local";
          if (host.openConfig) host.openConfig(which); // VS Code: an editor tab
          else await configEditor(which);
          return;
        }
        case "/memory": {
          const r = await host.rpc("memory/get", {});
          sheet("Memory (shared across workspaces)", r.content || "# Memory\n", true, (c) => host.rpc("memory/set", { content: c }));
          return;
        }
        default: localNotice(`Unknown command ${cmd}`, "warn");
      }
    }

    async function submit() {
      if (st.readOnly) return;
      const text = input.value.trim();
      if (st.busy && !text) { if (st.sessionId) host.rpc("session/cancel", { sessionId: st.sessionId }); return; }
      if (!text) return;
      input.value = ""; autosize(); hideSuggest();
      if (text.startsWith("/")) { await slash(text).catch((e) => localNotice(String(e.message || e), "error")); return; }
      try {
        if (!st.sessionId) {
          if (!host.createSession) { localNotice("Pick a session first.", "warn"); input.value = text; return; }
          const id = await host.createSession();
          // Chosen before the chat existed: thinking level, approval mode, scope.
          const pending = st.pendingThinking, early = st.pending;
          if (early.mode === "auto") await host.rpc("session/setMode", { sessionId: id, mode: "auto" }).catch(() => {});
          if (early.scope) await host.rpc("session/setHostAccess", { sessionId: id, on: true }).catch((e) => localNotice(String(e.message || e), "error"));
          await open(id);
          if (pending) await host.rpc("session/setThinking", { sessionId: id, level: pending }).then(() => refreshThinking()).catch(() => {});
        }
        const steering = st.busy;
        if (!steering) setStatus(Object.assign({}, st.status || {}, { busy: true, line: "sending…" }));
        await host.rpc("session/prompt", { sessionId: st.sessionId, text }); // while busy: steers the running turn
        updateSend();
      } catch (e) {
        setStatus(Object.assign({}, st.status || {}, { busy: false }));
        localNotice(String(e.message || e), "error");
        input.value = text;
      }
    }

    function autosize() { input.style.height = "auto"; input.style.height = Math.min(200, input.scrollHeight) + "px"; }
    input.addEventListener("input", autosize);
    input.addEventListener("input", () => updateSend());

    // Slash suggestions: typing "/" lists the matching commands above the input, each with its explanation.
    let sugList = [], sugSel = 0;
    function hideSuggest() { suggest.hidden = true; suggest.textContent = ""; sugList = []; }
    function pickCommand(c) {
      hideSuggest();
      if (c.arg) { input.value = c.name + " "; autosize(); input.focus(); return; }
      input.value = ""; autosize();
      slash(c.name).catch((e) => localNotice(String(e.message || e), "error"));
    }
    function updateSuggest() {
      const v = input.value;
      if (st.readOnly || !/^\/\S*$/.test(v)) { hideSuggest(); return; }
      const q = v.toLowerCase();
      const starts = commands.filter((c) => c.name.startsWith(q));
      const list = starts.length ? starts : commands.filter((c) => c.name.includes(q.slice(1)));
      if (!list.length) { hideSuggest(); return; }
      sugList = list; sugSel = Math.min(sugSel, list.length - 1);
      suggest.textContent = "";
      list.forEach((c, i) => {
        const row = h("div", "row" + (i === sugSel ? " sel" : "")); row.setAttribute("role", "option");
        row.append(h("span", "name", c.name + (c.arg ? " " + c.arg : "")), h("span", "desc", c.desc));
        row.onpointerdown = (e) => e.preventDefault(); // keep the keyboard open
        row.onclick = () => pickCommand(c);
        suggest.appendChild(row);
      });
      suggest.hidden = false;
      const sel = suggest.children[sugSel]; if (sel) sel.scrollIntoView({ block: "nearest" });
    }
    input.addEventListener("input", () => { sugSel = 0; updateSuggest(); });
    input.addEventListener("blur", () => setTimeout(hideSuggest, 150));
    input.addEventListener("keydown", (e) => {
      if (suggest.hidden || !sugList.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); e.stopImmediatePropagation();
        sugSel = (sugSel + (e.key === "ArrowDown" ? 1 : sugList.length - 1)) % sugList.length; updateSuggest();
      } else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.isComposing)) {
        e.preventDefault(); e.stopImmediatePropagation();
        pickCommand(sugList[sugSel]);
      } else if (e.key === "Escape") {
        e.preventDefault(); e.stopImmediatePropagation(); hideSuggest();
      }
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !(host.kind === "phone" && window.matchMedia("(pointer: coarse)").matches)) { e.preventDefault(); submit(); }
      if (e.key === "Escape" && st.busy && st.sessionId) host.rpc("session/cancel", { sessionId: st.sessionId });
    });
    send.onclick = submit;
    brand.onclick = () => host.onLogo && host.onLogo();
    newBtn.onclick = () => (host.onNewSession ? host.onNewSession() : open(null));
    /** Auto approval always needs a deliberate yes (chip and /auto alike); manual is instant. */
    /** Approval mode: the chat's, or (new chat) the one it starts with. */
    async function applyMode(modeName) {
      if (st.sessionId) await host.rpc("session/setMode", { sessionId: st.sessionId, mode: modeName });
      else { st.pending.mode = modeName; renderChips(); }
    }
    function confirmAuto(onDone) {
      confirmBox(st.sessionId ? "Turn on auto approval for this chat?" : "Start this chat with auto approval?",
        "Edits are applied without asking. Commands are checked by the side model and only run on its clear approval; anything unclear, outside the project, installing packages or changing git history (commit, push, …) still asks you.",
        "Turn on auto", async () => { await applyMode("auto"); onDone && onDone(); });
    }
    function confirmAll(onDone) {
      confirmBox(st.sessionId ? "Allow everything in this chat?" : "Start this chat with allow all?",
        "Nothing asks you any more: every edit and every command runs right away, also outside the project, package installs, git commit and push, and closing programs. Only changes to Climber's own settings and failed hooks still ask. Your scope (project or computer) still applies. Only this chat is affected.",
        "Allow all", async () => { await applyMode("all"); onDone && onDone(); });
    }
    /** Approval mode picker: manual (instant), auto and allow all (each confirmed). */
    function modePicker() {
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet c-cmds");
      sh.appendChild(h("h3", null, "Approval mode"));
      const list = h("div", "list");
      const shut = () => { ov.remove(); document.removeEventListener("keydown", onKey); };
      const onKey = (e) => { if (e.key === "Escape") shut(); };
      const cur = currentMode();
      for (const k of ["manual", "auto", "all"]) {
        const row = h("button", "row" + (k === cur ? " active" : "") + (k === "all" ? " danger" : ""));
        row.append(h("span", "name", MODES[k].label), h("span", "desc", MODES[k].desc[0].toUpperCase() + MODES[k].desc.slice(1) + (k === cur ? " (current)" : "")));
        row.onclick = () => {
          shut();
          if (k === cur) return;
          if (k === "manual") applyMode("manual").then(() => localNotice("Manual approval: every edit and command asks you first.")).catch((e) => localNotice(String(e.message || e), "error"));
          else if (k === "auto") confirmAuto(() => localNotice("Auto approval on."));
          else confirmAll(() => localNotice("Allow all: nothing asks in this chat (except Climber's own settings and failed hooks)."));
        };
        list.appendChild(row);
      }
      const btns = h("div", "btns"); const close = h("button", "c-btn", "Close"); close.onclick = shut; btns.appendChild(close);
      sh.append(list, btns); ov.appendChild(sh);
      ov.onclick = (e) => { if (e.target === ov) shut(); };
      document.addEventListener("keydown", onKey);
      document.body.appendChild(ov);
    }
    /** Scope project/computer: a deliberate yes to widen it, instant back to the project. */
    async function applyScope(computer) {
      if (st.sessionId) await host.rpc("session/setHostAccess", { sessionId: st.sessionId, on: computer });
      else { st.pending.scope = computer; renderChips(); }
    }
    function toggleScope(want) {
      if (st.readOnly) return;
      const computer = st.meta ? !!st.meta.hostAccess : !!st.pending.scope;
      const target = want === undefined ? !computer : want;
      if (target === computer) { localNotice(computer ? "Scope is already the whole computer." : "Scope is already this project."); return; }
      if (!target) {
        applyScope(false).then(() => localNotice("Scope: this project. The agent works inside the project folder again.")).catch((e) => localNotice(String(e.message || e), "error"));
        return;
      }
      confirmBox("Let the agent work on the whole computer?",
        "Its file tools may read and write anywhere on this computer, not just in the project, and its commands run without the project sandbox (full environment, unrestricted network). Your approval mode still applies; git commit/push still ask. Only this chat is affected.",
        "Allow the whole computer", async () => { await applyScope(true); localNotice("Scope: the whole computer, for this chat."); });
    }
    hostChip.onclick = () => toggleScope();
    mode.onclick = async () => {
      if (st.readOnly) return;
      modePicker();
    };

    function confirmBox(titleText, text, okText, onOk) {
      const ov = h("div", "c-overlay"); const sh = h("div", "c-sheet");
      sh.appendChild(h("h3", null, titleText));
      const p = h("p", null, text); p.style.cssText = "margin:0;padding:12px 14px;color:var(--muted)";
      const btns = h("div", "btns");
      const no = h("button", "c-btn", "Cancel"); no.onclick = () => ov.remove();
      const ok = h("button", "c-btn primary", okText); ok.onclick = async () => { ov.remove(); await onOk(); };
      btns.append(no, ok); sh.append(p, btns); ov.appendChild(sh);
      ov.onclick = (e) => { if (e.target === ov) ov.remove(); };
      document.body.appendChild(ov);
    }

    /** Number on the logo: chats waiting for the user (approval or question); 0 hides it. */
    function setBadge(n, tip) { badge.hidden = !n; badge.textContent = n > 9 ? "9+" : String(n || ""); brand.title = n ? `Sessions: ${tip || n + " waiting for you"}` : "Sessions"; }
    const api = { open, openSnapshot, event, setConnection, setHunks: (id, mask) => { setHunks(id, mask); if (sub) sub.setHunks(id, mask); }, setBadge, notice: localNotice, focus: () => input.focus(), get sessionId() { return st.sessionId; }, get meta() { return st.meta; }, get readOnly() { return st.readOnly; }, sheet, configEditor };
    return api;
  }

  window.ClimberChat = { create, markdown, LOGO, VERSION };
})();
