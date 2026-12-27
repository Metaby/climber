# Climber — MVP spec (revised)

## Scope
- Local-first agentic coding harness for VS Code.
- **MVP only** for now.
- Spec contents: **requirements, architecture, security, and acceptance criteria**.
- Implemented; this spec is kept current with decisions made during implementation (see "Revisions" at the end). Open items: `docs/GAPS.md`.
- Climber is a **general harness** (to be offered as open source): nothing in it is specific to one model, MCP server or model-switching dashboard; installations are described by configuration files.

## Ownership model
- The **VS Code instance in a project is the owner** of the workspace, the session, and the lifecycle — like a Claude Code VS Code extension.
- The **device is a pure endpoint**: it sends prompts, answers questions, reviews diffs, approves/denies, and views content. It owns nothing.
- The workstation relay is transport and storage, not ownership.

## Architecture
- Build a **new Climber runtime from scratch** (agent loop included).
- **Climber's own protocol** for **VS Code ↔ sidecar** (NDJSON RPC over a local socket; the sidecar is shared/long-lived, not stdio), documented and versioned in `docs/PROTOCOL.md`. Not ACP: it carries per-change approvals, the status panel, watchers, model switching and the device link, which ACP has no words for. An ACP adapter may be added later (contributions welcome).
- **Custom secure transport** for **device ↔ relay ↔ sidecar**; the relay forwards device requests to the sidecar as calls of the same protocol.
- The sidecar runs **on the laptop** and **dials out** — **LAN-first** (direct to the workstation), falling back automatically to a **public endpoint** (e.g. a small VPS with a TLS reverse proxy) when the workstation network is unreachable. The workstation reaches that endpoint through an outbound tunnel; the store stays on the workstation. No inbound ports at home.
- VS Code extension manages a **shared local sidecar**: connect to an existing sidecar or launch a new independent process if none exists.
- Multiple chats are **logical sessions** on the sidecar. The sidecar serves **all open VS Code windows/workspaces simultaneously**; the device can switch between them.
- Workstation model gateway provides **local inference only** through engine adapters; no cloud providers.
- Device remote access goes through the **workstation gateway as an authenticated relay**; VPN is not required.
- Device client is an **installable PWA** (add-to-homescreen web app, no app-store install).

## Sessions and lifecycle
- Support existing and new sessions from the device — only within workspaces that have an open VS Code instance.
- Support clarification/questionnaire flows in VS Code and on the device.
- Device disconnect: the agent **keeps running** (the VS Code instance owns the session).
- VS Code close/restart: running tasks **pause** (not killed); history persists and sessions resume on reopen. The sidecar **exits after pausing** when the last VS Code window closes. With several windows, closing one pauses only the tasks of its folders (also when a folder is removed from a window); the others go on.
- **Opt-in `runWithoutVsCode`** (laptop config, off by default): the sidecar keeps running after the last window closes, tasks are not paused, interrupted tasks resume when the sidecar starts, and the device may use every folder a VS Code window has opened before (plus configured `workspaces`). Changes are then reviewed and approved on the device. Without it, the rules above apply unchanged.
- **Device cannot resume a paused task** — only reopening VS Code resumes it.
- Sidecar crash: tasks **auto-resume from the last checkpoint** using the journal (see below); partial side effects are detected from the journal, not silently lost.
- Workstation down (relay or model gateway unreachable): the sidecar **pauses tasks and retries**; it resumes from checkpoints when the workstation returns.
- Stale sidecar (older version found): the extension **pauses tasks, restarts the sidecar, and resumes from checkpoints**. If the restart fails twice, it stops auto-retrying and prompts the user.
- History: the **laptop holds the working copy** (where the agent runs, as other coding agents do) and **mirrors every session to the workstation relay**, which also holds the shared store (memory, audit, a copy of the journal). The device reads the mirror while the laptop is offline; a laptop restores mirrored sessions of its own folders when its copy is missing. Chats keep working while the workstation is unreachable.
- The `/clear` command **archives** the old session (history retained on the relay) and starts a new fresh session.

## Permissions and security
- Device or VS Code can approve agent actions/permissions.
- Agent-proposed edits/diffs can be reviewed and approved/denied from VS Code or device.
- **Approvals are content-bound, single-use, and expire after 5 minutes** — an approval applies only to the exact command/diff hash it was issued for. If device and VS Code both respond, the **first decision wins**; later responses are rejected.
- If no human responds by the 5-minute expiry, the task **pauses and the user is notified**.
- First-time device access requires **pairing approval in VS Code once per device**, via a **QR code** shown in VS Code containing a one-time pairing token and the relay address.
- Pairing is **revocable from VS Code**; revocation takes effect immediately. No pairing expiry.
- Device has **no terminal, shell, or unrestricted OS access**.
- The VS Code ↔ sidecar local socket has **no authentication** (explicit decision: two local processes on the user's own machine). The named pipe keeps Windows' default permissions: other local accounts can read but not write, so they cannot send requests (a stricter ACL needs a native helper; not done).
- **Audit log on the relay**: approvals/denials, shell commands, diffs applied, pairing/revocation, screenshot captures. **Hidden by default** — shown only when explicitly opened.

## Shell execution
- VS Code agent can run **approved shell commands**.
- **Manual and auto approval modes** are both required from the beginning.
- Auto mode uses a second local AI **side model** for command assessment.
- Side model is also used for **session/chat title generation**.
- Side model unavailable, timeout, or unclear verdict: **fail closed to manual approval**. Default side-model timeout is **30 seconds, configurable**.
- Side model runs on a **separate dedicated local inference endpoint on the workstation**, independent of the main model gateway.
- Default shell mode: **project-only sandbox** (below) with manual/auto approval, or **allow all** (nothing asks, except changes to Climber's own settings and a failed or invalid beforeCommand hook; the scope still applies). **Manual approval is the default**; auto approval, allow all and scope "computer" are explicit per-session opt-ins, each confirmed in a dialog (`/auto`, `/scope` or the header chips; also before a new chat's first message).
- **Scope** (per session, `/scope`, header chip "📁 project" / "💻 computer"; called host access internally): with "computer", file tools may read and write outside the workspace, shell commands get the full environment and unrestricted network; outside paths and installs no longer force manual approval. Subagents inherit it. Shown as a red chip; switching it is audited.
- Git commands that change history, branches or remotes, or run hooks (commit, push, pull, merge, rebase, checkout, switch, cherry-pick, revert, am, reset, clean, hook settings) **always need a human approval, also in auto mode**; read-only git commands (status, diff, log) follow the normal rules.
- Sandbox mode: harness operates **within the project but nothing outside** — the project boundary is the **workspace root**; absolute paths outside it are blocked, and **symlinks pointing outside are not followed**.
- Sandbox enforcement is **Climber policy enforcement**; OS-level isolation (e.g. container-based, portable across operating systems) is an optional stronger mode **after the MVP**.
- Network in sandbox mode: **manual approval for installations only**; web search remains allowed. Host-access mode has unrestricted network.
- Shell output is shown in the chat as a **summary, with full output expandable on demand**.

## Media
- MVP media: **text + images/screenshots**; audio/video later.
- Capability negotiation is per model. If the selected model has **no vision capability, screenshot capture is blocked** and the agent/user are notified.
- Agent screenshot capture needs **no approval only for project windows**: the VS Code window of the session's workspace, a program whose executable lies inside the workspace, and a browser whose active tab shows a localhost page (read from the address bar). Capture of anything else requires approval in manual mode, bound to that exact window; in auto mode screenshots need no approval (they go only to the user's own model and are ephemeral unless stored). Asking to capture a window named like an image file of the workspace attaches that file instead.
- Switching to a model without vision keeps earlier screenshots in a running chat; such a chat may fail with that model (accepted).
- Screenshots are **ephemeral by default** — sent to the model only, not stored, not visible on the device. Storing a screenshot (and making it visible on the device via the relay) is an explicit per-capture opt-in.
- Later audio support retains the no-approval audio input rule; agent-initiated microphone/audio capture requires approval.

## File conflicts
- Claude Code-style: a write is **rejected if the file changed on disk since the agent last read it**. The agent re-reads and retries against fresh content. Only pause/ask the user if the retry is ambiguous or keeps failing.
- Every approved write keeps a **snapshot** of the file's previous content (laptop, per session, 7 days). **Undo** on an applied change (VS Code and device) restores it, or removes a file the agent created; refused while the agent works or when the file changed since. The agent is told with the next message.

## Project context
- The agent auto-loads **`BELAY.md`** (uppercase) at the workspace root plus **`.climber/` context files**. Workspace files override user-level ones (`~/.climber/BELAY.md`).
- Climber **auto-discovers existing instruction files** (e.g. `AGENTS.md`) and asks the user to migrate them into `BELAY.md`.

## Memory
- Memory lives **on the relay, shared across workspaces**, as **one shared markdown file**. The agent writes memories freely and curates on write (dedupe, group under headings, prune stale entries); the user can always ask the agent to add something important.
- `/memory` **opens the memory file editable** so the user can change it directly.
- Memory is not session history — it persists across sessions and workspaces.

## Skills
- Skills are **markdown files in `.climber/skills/`**, auto-discovered and loaded by the agent on demand, **without approval** (local workspace files are trusted like `BELAY.md`).
- No skill registry or downloads in MVP.

## MCP
- MCP servers are managed **centrally by the workstation gateway**, globally and model-dependent — not per workspace.
- MVP scope: **web search and the knowledge database**. **Read-only MCP tools need no approval; write tools need approval.**

## Subagents
- The agent may spawn **subagents** with the same sandbox and approval rules as the parent. Subagent activity is shown **nested in the chat** under the parent.
- The agent may start more subagents than may work at once: the others wait in a **queue** (first come, first served, across chats). Each subagent's own chat can be opened, and the subagent stopped alone, also while it waits.
- The number of parallel subagents is a **gateway per-model setting**; whether the main agent pauses while subagents run is configured on the workstation per model (`subagentMode`): **"wait" (default)** returns each report as the tool result; "continue" runs subagents in the background and delivers each report later as a notification turn. Stop and closing VS Code also stop background subagents.

## Model selection
- The workstation provides whatever model(s) it is currently serving; Climber lists **exactly those** and no others. With a single provided model it is always the default; with two or more, VS Code/device may select among them.
- Clients cannot choose arbitrary providers/models.
- A later `/model` slash command will call a generic **gateway endpoint hook** to actively switch the served model. This is specified independently of any specific dashboard.
- The gateway carries **per-model configuration**, including context size, compaction threshold (%), and parallel-subagent count.

## Context management
- When a session approaches the model's context limit, the agent **auto-compacts**: older history is summarized, recent turns kept, summary stored on the relay; the user is notified.
- Compaction threshold and context size come from the gateway per-model configuration.
- **Context usage is shown per session in VS Code and on the device.**

## Git
- The agent may **commit, branch, and push** — all on approval.

## UI
- VS Code chat lives in an **editor-area chat tab** (no terminal UI). Diffs open **side-by-side in the editor diff viewer** with per-hunk Accept/Reject; proposed content is not editable in the diff. Shell approvals appear in the chat tab.
- Device PWA shows **summaries by default** (chat, diffs, approvals); tapping expands to the **full mirror**. It loads fresh files when online and opens from a cached copy when the relay is unreachable.
- **Web Push** notifications for approvals/questions, plus a VS Code notification.
- **Questions:** the agent asks with `ask_user` (optional answer choices shown as buttons; free text always possible). The turn ends with the question (nothing blocks, survives restarts); the user's next message answers it. Push and VS Code notifications go out as for approvals. Subagents cannot ask.
- A command list (tap the hint under the input) shows every slash command with a short explanation.

## Slash commands
- MVP set: `/compact`, `/model` (gateway hook, later), `/belay` (show loaded context), `/memory` (open memory file editable), `/clear` (archive the session and start a fresh one), `/id` (show this session's unique ID).
- Session titles come from the side model; if it is unavailable, generation fails silently and the session keeps a placeholder title: an **uncurated mountain + weather** combination (e.g. `snowy-k2`, `sunny-everest`); duplicates allowed.

## Timers, watchers, and status panel
- The agent may set **timers and watchers** (files, processes, and network conditions). Results wake the session as a new turn.
- The agent creates timers/watchers freely, but they only **notify** — every action they trigger still needs normal approval.
- **Status timers** (agent tool `status_timer`, or the user's `/timer every 5m for 2h <task>`): every N minutes (at least 1; default for 2 hours, at most 24) a short check runs the task in a throwaway child session that sees the chat so far but adds nothing to it. Its one-line result goes to the session's status panel and the timer's single row in the chat (Stop button, history). A tick while the chat works is skipped, not queued. An approval given to a check is remembered for later checks of the same timer (never for Climber's own settings). A check answering "DONE: …" ends the timer.
- **Status overview** of all chats: in VS Code a "Status" view under "Sessions" in the Climber sidebar (latest entries, running timers with Stop); on the device a "Status" section at the top of the chat list. Status updates do not send push notifications; a check that needs an approval does, like any approval.
- Timers/watchers **survive pause, crash, and workstation outages**; events queue and are delivered on resume.
- Each session has a **status panel** (VS Code chat tab + device summary) separate from the chat transcript, persisted per session. The agent writes progress, phase, and heartbeat there — throttled, and only when it makes sense (meaningful progress/phase change) or when the user requests it, not on a regular schedule by default. Periodic updates are **status timers** (below); `/status` shows the panel's history and the chat's timers.

## Planning decisions (G1–G40)

- **Stack:** TypeScript/Node everywhere; one monorepo.
- **Transport:** Windows named pipe + NDJSON + version handshake (protocol numbers, previous one accepted for one release; see `docs/PROTOCOL.md`); default pipe permissions, no token. Relay: WSS outbound, LAN-first with automatic fallback to the public endpoint; that endpoint only forwards, the store stays on the workstation.
- **Gateway:** REST/JSON (`GET /models`, `POST /model/switch`); push notification via the existing relay connection; model switch is blocked while any agent is running (warn, nothing happens). Context preserved on switch, compact if the new context is smaller, vision re-checked.
- **Store:** SQLite on the relay (history mirror, journal copy, audit, memory, devices); session working copies on the laptop. Agent reads its own session and the other sessions of the same project (workspace) unrestricted; sessions of other projects only with explicit user approval per request, also in auto mode (`read_chat` by ID: messages, replies, questions and one line per tool call); `/id` shows the session's unique ID.
- **Journal:** checkpoint before each tool call; file edits snapshot-restorable; shell side effects flagged, not auto-undone.
- **Context files:** `BELAY.md` migration prompt once per workspace, suppress on decline until the file changes, re-requestable via `/belay`. User-level file at `%USERPROFILE%\.climber\BELAY.md`.
- **Memory:** one shared markdown file; agent prunes anything stale (including user edits) but informs the user in detail whenever it prunes.
- **Skills:** `SKILL.md` with YAML frontmatter (`name`, `description`, `triggers`); skills are instructions only — shell still needs normal approval.
- **MCP:** gateway lists servers per model; web search = SearXNG, knowledge = knowledge-base service; write approvals hash tool + full arguments.
- **Subagents:** workstation config decides pause vs. continue; approvals attributed to the requesting subagent, shown nested.
- **Compaction:** main model writes the summary; viewable on request, not editable.
- **Push:** standard Web Push + VAPID via the relay; iOS only when installed (16.4+).
- **Screenshots:** free capture = this workspace's VS Code window, programs started from inside the workspace, and browser windows whose active tab is on localhost.
- **Sandbox:** policy blocks outside-root file access; subprocesses get a workspace-safe environment; git hooks/package managers are approval-gated.
- **Scope "computer":** per-session only by default, configurable to per-workspace or global.
- **Auto approval:** structured whole-command verdict (approve/deny/unclear); unclear → manual.
- **Approvals:** expiry runs from request creation (server timestamp); git approvals hash commit message + staged files, push bound to remote + branch; pending diffs are invalidated if the user edits the file.
- **Webview:** strict CSP (nonce), allowlist message bridge, no raw HTML.
- **Titles:** uncurated mountain + weather generation; duplicates allowed.
- **Device:** all slash commands supported, `/memory` editable; archived sessions listed separately, viewable and restorable (also from the device).
- **Retries:** exponential backoff capped at 30 s, indefinite while VS Code is open.
- **Audit:** indefinite retention, viewable on VS Code and device.
- **Pairing:** QR token valid 5 minutes, single-use.
- **Versioning:** sidecar bundled with the extension; relay/PWA accept the previous version for one release; relay upgraded first.
- **Testing:** mock gateway + recorded fixtures, live smoke tests when the workstation is free. PWA acceptance via desktop browser only (no second physical device).

## Acceptance criteria
- VS Code provides editor-area agentic chat without a terminal UI.
- Shared sidecar supports multiple logical sessions and multiple workspaces; it exits after pausing when the last window closes, with no orphaned processes.
- Device (installable PWA) can pair via QR, start/resume sessions in open workspaces, and use prompts, questions, diffs, approvals and stop — without shell access. Device cannot resume a paused task (unless `runWithoutVsCode` is on). A separate "pause" is not offered: Stop keeps the whole conversation, and the next message continues. A message sent while the agent works **steers** it: it is shown at once and reaches the model before its next step (after the running tool); the send button then reads **Steer**, and **Stop** with an empty input.
- Manual and auto shell approval work; side-model failure, timeout (default 30 s, configurable), or unclear verdict falls back to manual approval.
- Approvals are content-bound, single-use, 5-minute expiry, first decision wins on concurrent responses; expiry pauses the task and notifies.
- Project-only sandbox mode restricts harness access to the workspace root (symlinks outside blocked); OS-level isolation is optional. Sandbox network: installations need manual approval, web search allowed.
- Screenshot capture, ephemeral default, approval outside the workspace, and no-vision blocking follow the rules above.
- Crash and workstation-outage recovery: journal + checkpoint, auto-resume, partial side effects detected.
- `BELAY.md`/`.climber/` context loads with workspace-over-user precedence; existing instruction files trigger a migration prompt. Skills load on demand from `.climber/skills/`; MCP tools come from the gateway (web search, knowledge database).
- Auto-compaction respects gateway per-model thresholds; context usage is visible per session on both clients. Subagents respect gateway parallel limits and workstation pause configuration.
- Timers/watchers notify only, queue across pause/crash/outage, and wake the session as a new turn; the status panel shows agent progress (event-driven, or from status timers) separately from the transcript.
- Reads of sessions in the same project are unrestricted; reads of other projects' sessions are approval-gated; `/id` shows the session's unique ID.
- Negative cases: revoked device is denied immediately; expired/stale approvals are rejected; concurrent approve/deny resolves to first decision; sandbox escape attempts (symlink, absolute path) are blocked; stale sidecar restarts after pausing, with manual prompt after two failures.

## Revisions

**2026-12-23** — decisions after the implementation review:
- Own protocol instead of ACP (documented in `docs/PROTOCOL.md`, versioned with protocol numbers).
- History: laptop working copy mirrored to the relay (was: relay as the only store).
- `runWithoutVsCode` as a documented opt-in exception to VS Code ownership.
- Git: commit/push/history-changing commands always ask, also in auto mode; commit approvals list
  the staged files and push approvals remote, branch and commits; both are void if that changes
  before the command runs.
- `/auto` and `/host` need a confirmation; host access implemented as a per-session opt-in.
- `ask_user` questions with push; file snapshots with Undo; `subagentMode` per model.
- Screenshot free-capture rules made checkable (workspace app, localhost tab); browser-tab
  capture beyond localhost and OS-level sandboxing after the MVP.
- Relay key only in a header (`?key=` accepted for one more release); stop instead of pause on the
  device; default pipe permissions; vision-less models after screenshots accepted as is.
- Cross-session reads (`read_chat` by `/id`): sessions of the same project are read freely, only
  other projects' sessions need approval (the first version asked for every other session).
- Messages sent while the agent works steer the running turn instead of stopping it. Tool rows say
  "auto-approved" / "approved by side model"; images are shown in the chat, not inside the
  collapsed tool row.
- Chats waiting for the user (approval or question) are marked in the VS Code chat list and the
  device's chat list, with a count on the Climber icon (activity bar) and on the device's logo.
  Tapping a notification opens exactly that chat. The VS Code list groups chats by day, shows each
  chat's model and has a search over titles and messages (archive included). Context usage is
  shown live while the model generates.
- Archived chats can be restored from the device too (archive list, or the note in the opened
  chat); before, only VS Code could restore them.
- Thinking level per chat: the relay config defines each engine's levels as the request fields that
  select them (nothing model-specific in the code); chats pick one with the header chip or `/think`
  (subagents inherit it), the gateway adds its fields to every chat request, and the engine's
  default applies when a chat has none or the model lacks it. `/rename` renames a chat.
- "Host access" is called **scope** in the clients: a chip that always shows "project" or
  "computer" (`/scope`; `/host` still works). Approval mode and scope can be set in a new chat
  before its first message; they apply when it is created.
- A third approval mode, **allow all** (`/allowall`, or the mode chip, which now opens a picker):
  everything runs without asking, also outside paths, installs, git commit/push and killing by
  name; only Climber's own settings (`~/.climber`, also via commands) and failed hooks still ask.
- Status display: timers have a short name (agent's `label`, or derived from the task); checks
  answer in one short line, key number first; a percentage becomes a progress bar. The status bar
  pulses slowly while the chat has a running timer and flashes on a new result. The agent's
  `update_status` and `status_timer` calls are not shown as chat rows (the panel and the timer's
  row show them).
- The periodic status interval (`/status <minutes>`, the agent's `schedule_status_updates`) is gone:
  it only nudged the model between steps of a running task and did nothing while the chat was idle,
  and its tool competed with `status_timer`. Periodic updates are status timers; `/status` shows the
  status history and the chat's timers.
- The VS Code Status view is a webview with one card per chat (wrapped latest status, progress bar,
  timers with Stop, earlier entries on demand) and lists chats with a running timer or a status from
  the last 24 hours. A percentage is progress only at the start of a status line (or the agent's
  explicit `progress`), so "humidity 87%" is not a bar.
- Configuration from Climber itself: `/config-local` (the laptop's config) and `/config-relay`
  (the relay's config on the workstation) open the whole file as text, comments included: an
  editor tab in VS Code, an editor on the device (also from its menu; the relay's works with the
  laptop offline). VS Code and paired devices may both edit. Saving checks the file first, refuses a
  file that changed meanwhile, and keeps the previous version as a backup. The sidecar restarts
  onto a new local config, and the relay applies a new one live (engines, switch hook, side model,
  MCP servers), but only once no chat is working. The agent reads both with secret values masked
  and proposes edits as a diff that a human approves every time, also in allow-all mode; it cannot
  change masked values.
- Recovery instead of typing "continue": every model call (also compaction, titles and the side
  model's checks) waits out a network drop and goes on. A turn that still fails is tried again
  after 5, 15 and 30 s (compacting first if the request was too long; a wrong key, model or URL is
  not retried); after that its notice offers Resume, which goes on where the turn stopped without a
  new message.
- No fixed limit of tool rounds (`maxToolRounds` can still set one). A loop check watches the
  turn: the same call with the same arguments a third time without an edit in between, the same
  error three times in a row, or 40 rounds without an edit ask the side model whether the agent is
  stuck. It stops the turn only when the side model says so (or, without a side model, in the first
  two cases); the notice gives the reason and offers Resume.
- `BELAY.md` migration (G10): asked once per workspace, when Climber first opens a chat there, in
  VS Code and on devices alike (the answer is kept by the sidecar); "Not now" or closing the
  question holds until the other tools' files change; `/belay` offers it again. Migrate is not a
  chat message: the model writes a proposal in one request outside any chat, the user checks and
  edits it (an editor tab in VS Code, an editor on the device) and saves it as `BELAY.md`; the
  original files stay. Until then Climber reads `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and
  `.cursorrules` itself, and not once `BELAY.md` exists.
- History copy on the relay as rows, not one text per chat: the relay keeps each chat's state, every
  transcript item and every model message as rows with hashes. After a save the sidecar sends only
  the rows that are new or changed (a few KB, however long the chat is). Pictures (stored
  screenshots, `attach_image`) are blobs named by their content: on the laptop as files, on the relay
  in a table, each uploaded once; chats only refer to them, and clients load a picture when they
  show it (the device from the relay's copy, also while the laptop is offline). A connection that
  comes back catches up on what changed meanwhile. The link between sidecar and relay carries long
  messages in frames, so no message size limit on the way can cut it (a 53 MB chat with 15 pictures
  had been resent on every save and was cut off by the relay's 50 MB limit, again and again).
