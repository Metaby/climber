# Climber — Implementation plan (draft, no code yet)

Status: planning only, Q&A complete. Source of truth: `MVP-SPEC.md` (revised,
Q1–Q53 + G1–G46 decisions). No implementation starts until this plan is approved.

## 0. Principles

- VS Code instance owns workspace/session/lifecycle; device is a pure endpoint.
- Sidecar on the laptop dials out to the workstation relay; no inbound ports.
- ACP for VS Code ↔ sidecar; custom secure transport for device ↔ relay ↔ sidecar.
- Manual approval by default; auto approval and host access are per-session opt-ins.
- Everything recoverable: pause, not kill; journal + checkpoints on the relay.
- Stack (confirmed, G1/G2): TypeScript/Node for sidecar, extension, relay,
  and device PWA — one language, JSON-RPC throughout, VS Code webview for chat.
  One monorepo.

## 1. Target layout (proposed, G2)

```
Climber/
  MVP-SPEC.md
  PLAN.md
  sidecar/      # agent runtime, ACP server, journal/checkpoints, tools
  extension/    # VS Code extension: editor-area chat webview, diff UI
  relay/        # workstation relay: auth, pairing, history/memory/audit store
  phone/        # installable PWA: sessions, approvals, push
  shared/       # protocol types, ACP mapping, error codes (single source)
  docs/         # gateway contracts, threat model, test checklists
```

## 2. Phase 0 — Foundations (agent: 3–5 days)

Goal: buildable skeleton with no user-visible behavior.

- Monorepo scaffold, TypeScript config, lint/typecheck, test runner.
- `shared/`: protocol types for ACP messages, device↔relay messages, approval
  objects (content hash, single-use, expiry), session/workspace identifiers.
- Stub servers: sidecar answers `ping`; extension shows empty chat tab; relay
  accepts a dial-out connection; PWA shows a placeholder.
- CI-style local check script: build all four components, run unit tests.
- Exit criteria: all four components build and run; no feature code yet.

## 3. Phase 1 — Sidecar core + ACP (agent: 1–2 weeks)

Goal: a real agent loop that can read/edit files over ACP.

- Process lifecycle: singleton discovery, version check, auto-restart after
  pausing (two-failure fallback to a manual prompt).
- Local socket server (no auth, per decision Q19); ACP session registry:
  multiple logical sessions, multiple workspaces simultaneously.
- Agent loop: prompt → model call → tool calls → diff proposals → apply on
  approval. Claude-style write guard: reject writes to files changed since
  last read; re-read and retry; pause/ask only if ambiguous.
- Journal + checkpoints: record intent before each tool call; on crash or
  workstation outage, pause and auto-resume from the last checkpoint.
- Tool registry (interfaces only in this phase): read, edit, shell (stubbed
  approval), screenshot (stubbed), search.
- Context loading: `BELAY.md` + `.climber/` (workspace overrides
  `~/.climber/BELAY.md`); discovery prompt for legacy instruction files.
- Timers/watchers (files, processes, network) and the per-session status
  panel: notify-only, queued across pause/crash/outage, event-driven updates
  by default; periodic updates as status timers (revised: the interval setting was dropped).
- Exit criteria: scripted ACP client can run a read→edit session against a
  mock model; kill the sidecar mid-task and it resumes from checkpoint.

## 4. Phase 2 — VS Code extension (agent: 1–2 weeks)

Goal: usable chat in VS Code, diffs in the editor.

- Editor-area webview chat: prompt input, streaming responses, questions,
  context-usage meter, model selector (gateway-provided models only).
- Diffs: side-by-side diff viewer, per-hunk Accept/Reject, no in-diff editing.
- Shell approvals in chat; shell output as summary with expandable full text.
- Slash commands: `/compact`, `/belay`, `/memory`, `/clear`, `/id`, `/model` (stub
  until gateway hook exists).
- Status panel rendering in the chat tab (agent-written progress/phase, separate
  from the transcript).
- Session list, pause/resume, archive view for `/clear`ed sessions.
- Audit log view (hidden by default, opened explicitly).
- Exit criteria: full prompt→diff→approve→apply flow against the real sidecar
  with a mock model; screenshot-verified UI.

## 5. Phase 3 — Relay + gateway integration (agent: 1 week)

Goal: device can reach the laptop through the workstation, safely.

- Outbound dial-out tunnel from sidecar to relay; custom secure transport.
- Pairing: QR code with one-time token; revoke from VS Code, immediate effect.
- Store on the relay: history, journal, checkpoints, memory file, audit log.
- Gateway contract: list served models; per-model config (context size,
  compaction %, parallel-subagent count, pause behavior); `/model` hook;
  separate side-model endpoint; MCP gateway (web search, knowledge DB).
- Exit criteria: device pairs, sees sessions, sends a prompt; revocation
  disconnects it immediately; history survives a sidecar restart.

## 6. Phase 4 — Device PWA (agent: 1–2 weeks)

Goal: full endpoint on the device.

- Installable PWA; session list with workspace switching.
- Summaries by default (chat, diffs, approvals, status panel); tap expands to full mirror.
- Prompts, questions, diff/shell approvals, pause/cancel, context-usage meter.
- Web Push for approvals/questions; VS Code notification in parallel.
- Exit criteria: pair by QR, approve a diff and a shell command from the PWA
  (desktop-browser acceptance, no second physical device), receive a push for a
  pending approval.

## 7. Phase 5 — Shell, sandbox, approvals (agent: 1–2 weeks)

Goal: the security core works end-to-end.

- Manual approval (default) and auto approval via the side model; fail closed
  on unavailable/timeout (default 30 s, configurable)/unclear verdict.
- Approvals: content-bound hash, single-use, 5-minute expiry, first decision
  wins; expiry pauses the task and notifies.
- Sandbox: workspace-root boundary, absolute paths outside blocked, symlinks
  outside not followed; policy enforcement by default, OS-level optional.
- Network: sandbox = manual approval for installations only, web search free;
  host access = unrestricted (per-session opt-in).
- Subagents: same sandbox/approvals, nested display, gateway parallel limits,
  workstation pause configuration.
- Exit criteria: negative tests pass — symlink escape blocked, expired/stale
  approval rejected, concurrent approve/deny resolves to first, side-model
  timeout falls back to manual.

## 8. Phase 6 — Media, file conflicts, Git (agent: 1 week)

Goal: screenshots and Git under the decided rules.

- Screenshot capture: free inside the workspace/project, approval elsewhere;
  ephemeral by default (model only), opt-in storage + device visibility;
  blocked with notice when the model has no vision.
- File conflicts: Claude-style reject/re-read/retry (core from Phase 1, here
  hardened and tested).
- Git: commit, branch, push — all on approval, content-bound.
- Exit criteria: capture outside the workspace prompts; no-vision model blocks
  capture; push without approval is impossible.

## 9. Phase 7 — Memory, skills, MCP, compaction (agent: 1 week)

Goal: the agent's long-term behavior layer.

- Memory: one shared markdown file on the relay; agent curates on write
  (dedupe, group, prune stale); `/memory` opens it editable.
- Skills: `.climber/skills/` auto-discovered, loaded on demand, no approval.
- MCP via gateway: web search and knowledge DB, read-only free, write approved.
- Auto-compaction at the gateway per-model threshold; summary stored on relay,
  user notified; context usage shown on both clients.
- Session titles from the side model; silent fallback to uncurated
  mountain+weather placeholders (e.g. `snowy-k2`, `sunny-everest`); duplicates allowed.
- Exit criteria: memory persists across workspaces; compaction triggers at the
  configured % and the session continues coherently.

## 10. Phase 8 — Hardening and acceptance (agent: 1–2 weeks)

Goal: prove the spec's acceptance criteria, including the negative ones.

- Crash/outage drills: kill sidecar mid-shell, drop the workstation, stale
  sidecar restart — all resume from checkpoints.
- Security pass: sandbox escape attempts, stale approvals, revoked device,
  concurrent decisions, version skew.
- Desktop-browser PWA test checklist; screenshot-verified UI on VS Code and in the browser.
- Exit criteria: every acceptance criterion in `MVP-SPEC.md` has a passing
  test or a recorded manual verification.

## 11. Timeline (agent-only, uninterrupted)

Phases 0–8 total **8–12 weeks**. The long poles are Phase 1 (runtime from
scratch), Phase 2 (webview/diff UX), Phase 5 (approval/sandbox correctness),
and Phase 8 (recovery drills). Human input needed only for decisions (§12)
and desktop-browser PWA acceptance.

## 12. Open questions — answered in the Q&A passes (G1–G46)

All questions were answered one at a time; the decisions are recorded in
`MVP-SPEC.md` §"Planning decisions (G1–G40)" and §"Timers, watchers, and status panel". Summary: TypeScript/Node monorepo;
named pipe + NDJSON + version handshake; WSS relay, LAN-first
with a public-endpoint fallback (store on the workstation); REST gateway with push via
the relay and switch blocked while agents run; SQLite store with free reads
of the project's sessions and approval-gated reads of other projects' sessions (`/id`); checkpoint before
each tool call; `BELAY.md` migration prompt once per workspace; single
agent-curated memory file with detailed prune reporting; frontmatter skills;
gateway per-model MCP (SearXNG + knowledge DB); workstation subagent pause
config; main-model compaction summaries; Web Push/VAPID; free screenshot
capture for VS Code + project browser tabs + agent-launched windows; detailed
sandbox policy; per-session host access by default; structured auto-approval
verdicts; server-timestamp approval expiry; hashed git approvals; strict
webview security; uncurated placeholder titles; all slash commands on the
device; restorable archives; 30 s-capped backoff; indefinite audit; 5-minute
QR tokens; bundled sidecar with one-release compatibility; mock-gateway
testing and desktop-browser PWA acceptance (no second device; workstation busy
running the agent, so live tests are scheduled).

G41–G46 (timers/watchers/status panel): full timers and watchers (files,
processes, network), agent-created, notify-only, queued across pause/crash/
outage; per-session status panel in chat tab + device summary, event-driven by
default; periodic updates as status timers (revised: the interval setting was dropped).

The questions themselves, as asked, follow:

- G1. Language/runtime: TypeScript/Node everywhere (proposed), or a compiled
  sidecar (Rust/Go) with TypeScript clients?
- G2. Repo shape: one monorepo, or separate repos per component?
- G3. ACP transport: local socket type (named pipe vs. loopback TCP), framing,
  and version negotiation between extension and sidecar.
- G4. Singleton discovery: how does the extension find a running sidecar
  (lock file, well-known pipe name, registry entry)?
- G5. Relay transport: outbound connection type and encryption (WSS/TLS),
  reconnect/backoff behavior.
- G6. Gateway contract: how models and per-model config are listed, the
  `/model` hook signature, and the side-model endpoint contract.
- G7. Side-model choice: which model, and what happens to titles vs. shell
  approval if the side-model endpoint is down.
- G8. History store format on the relay: database or files, retention, backup,
  migration.
- G9. Journal/checkpoint format: what counts as a checkpoint, and what
  rollback means for partial shell side effects.
- G10. `BELAY.md` migration prompt: when it appears, one-time or repeatable,
  and what happens if the user declines.
- G11. User-level `BELAY.md` path on Windows: `%USERPROFILE%\.climber\BELAY.md`
  (confirm the exact convention).
- G12. Memory-file edit conflicts: agent writes while the user edits the file
  via `/memory` — who wins, how is it merged?
- G13. Skill format: frontmatter/trigger conventions, how the agent decides
  to load a skill, size limits.
- G14. MCP gateway details: web-search provider and knowledge-DB query
  interface; how "model-dependent" mapping is expressed.
- G15. Subagent pause semantics: when the main agent pauses vs. continues,
  how results merge, and which subagent an approval is attributed to.
- G16. Compaction: main model or side model writes the summary; is the
  summary viewable/editable by the user?
- G17. Web Push on the PWA: VAPID/service-worker setup and iOS Safari limits.
- G18. Screenshot capture on Windows: window enumeration, and what counts as
  a "workspace/project window" for the free-capture rule.
- G19. Sandbox policy details: environment variables, `PATH`, git hooks,
  package-manager bypasses, process spawning.
- G20. Host-access opt-in: per session only, or remembered for the workspace?
- G21. Auto approval: what counts as an "unclear" side-model verdict, and how
  compound shell commands are parsed/assessed.
- G22. Approval expiry: 5 minutes from request or from presentation; what
  happens to an approval issued while the device is offline.
- G23. Git approval granularity: is the commit message part of the approved
  content, and is a push bound to remote + branch?
- G24. Diff pending approval while the user edits the same file: what happens
  to the pending diff?
- G25. Webview security: CSP, message bridge, and XSS hardening for the chat.
- G26. Local socket defaults: Windows named-pipe security descriptor when the
  socket is unauthenticated.
- G27. Placeholder titles: curated summit list and weather list; uniqueness
  rules when two sessions get the same name.
- G28. Slash commands on the device: does the PWA support `/clear`, `/memory`,
  `/compact`?
- G29. Archived sessions: where they are listed, whether they can be restored.
- G30. Workstation-down retry: backoff, and when (if ever) the sidecar exits
  instead of retrying forever.
- G31. Multiple workspaces: what happens to device-visible sessions when one
  workspace window closes but others remain open.
- G32. Audit log: retention period and whether the device may view it.
- G33. Model switch mid-session: is context preserved, and does switching
  trigger compaction?
- G34. MCP write-approval binding: what exactly is hashed (tool, arguments,
  both)?
- G35. Test harness: how to test without live workstation models — mock
  gateway, recorded fixtures, or a test model slot?
- G36. Versioning: extension/sidecar/relay/PWA version-skew matrix and
  upgrade order.
- G37. Pairing QR token lifetime: how long is the one-time token valid?
- G38. Memory curation aggressiveness: how stale is "stale", and are user
  edits protected from pruning?
- G39. Skills and shell: a skill instructing shell use still goes through
  normal approval (confirm).
- G40. Acceptance environment: do we have a second physical device and a spare
  workstation slot for end-to-end tests?
- G41. Timers and watchers — does the agent get them in MVP (files, processes,
  network)?
- G42. Who controls timers/watchers — can the agent create them freely?
- G43. Status panel — where does it live, and what does the agent put in it?
- G44. Status updates — how often may the agent write?
- G45. Timers/watchers when the session pauses (VS Code closed, crash,
  workstation down)?
- G46. Periodic status updates for long tasks — how are they enabled?
