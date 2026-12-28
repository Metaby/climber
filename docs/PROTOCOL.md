# Climber protocol

How the parts of Climber talk to each other, for anyone who wants to build another client (an
editor plugin, a terminal UI, a bot) or check what goes over the wire. Climber uses its own small
protocol instead of ACP (Agent Client Protocol): it carries things ACP has no words for, such as
per-change approvals, the status panel, timers and watchers, model switching and the device link.
An ACP adapter on top of this protocol would be a welcome contribution.

```
editor ──pipe (NDJSON RPC)── sidecar ──WebSocket (dial-out)── relay ──WebSocket── device
                                                               └─HTTP── model engines, MCP servers
```

## Versions

Every part carries a protocol number (`PROTOCOL`, now **3**) and accepts the previous one
(`MIN_PROTOCOL`, now **2**; clients of protocol 2 send no number). Upgrade the relay first.

| Link | Client sends | On mismatch |
|---|---|---|
| editor → sidecar | `initialize` param `protocol` | too old: error "update the Climber extension" |
| sidecar → relay | header `x-climber-protocol` | relay closes the socket with code **4426** and what to update |
| device → relay | query `proto` on `/phone-ws` | code **4426**, message `{type:"outdated"}`: reload the app |

The relay tells devices the lowest protocol among connected laptops (`{type:"sidecar", protocol}`)
so a device can say when the laptop runs an older Climber. The constants live in
`sidecar/src/protocol.ts`, `relay/src/protocol.ts`, `extension/src/client.ts` and `phone/app.js`;
a relay test keeps them equal.

## Editor ↔ sidecar

**Transport:** Windows named pipe `\\.\pipe\climber-sidecar`, elsewhere the Unix socket
`~/.climber/sidecar.sock` (`CLIMBER_PIPE` overrides). One JSON object per line (NDJSON), UTF-8.
No authentication: only the same user's processes can write to the pipe.

**Requests** `{"id": 1, "method": "session/new", "params": {...}}` →
**responses** `{"id": 1, "result": {...}}` or `{"id": 1, "error": {"message": "..."}}`.

**Notifications** from the sidecar (no `id`):

- `{"method": "event", "params": {"sessionId": "...", ...event}}`: a session event (below).
- `{"method": "model", "params": {"model": {...} | null}}`: the served model changed.

**Handshake:** `initialize {clientVersion, protocol, kind: "vscode", workspaces: [folder, ...]}` →
`{version, build, protocol, model, relayProblem}`. Send it again when the window's folder list
changes (it replaces the list). `kind: "vscode"` marks an editor window: the device may only use
folders an editor window has open, and the sidecar exits 20 s after the last editor window
disconnects (unless `runWithoutVsCode` is set). A client gets events for every session it
created or opened (`session/open`), and list changes (`meta` events) for all sessions.

### Methods

| Method | Params | Result / notes |
|---|---|---|
| `ping` | | `{pong, version, build, protocol}` |
| `climber/version` | | `{sidecar: {version, build, protocol}, relay: {version, protocol} \| null, relayConfigured}` |
| `initialize` | see above | |
| `sidecar/shutdown` | | editor only; pauses running turns and exits |
| `workspaces/list` | | folders the device may use |
| `model/info` | | `{model, sideModel, relay}` |
| `model/list` | `fresh?` | engines from the relay gateway |
| `model/switch` | `name` | refused while any agent works; returns `{ok, model, test}` after a quick test |
| `model/test` | | the quick test alone |
| `session/list` | `workspaceRoot?, includeArchived?, archivedOnly?` | `{sessions: [meta + busy, open]}` |
| `session/new` | `workspaceRoot, approvalMode?` | `{session, legacyFiles}` |
| `session/open` | `sessionId` | `{session, items, status, panel, approvals, workspaceOpen, watchers, queuedWakes}`; subscribes. Also takes a subagent's session (`subagent.id` of its row, `session.parentId` set): its events come only to clients that opened it |
| `session/close` | `sessionId` | unsubscribes |
| `session/prompt` | `sessionId, text, wait?` | starts a turn (`wait`: resolves with the final text) |
| `session/cancel` | `sessionId` | stops the turn and its subagents, working and queued; with a subagent's session: only that one, and the main agent is told |
| `session/image` | `sessionId, itemId` | `{dataUrl}`: a row's picture (`imageRef`); chats carry only references, clients fetch pictures when they show them |
| `session/resume` | `sessionId, wait?` | a stopped turn goes on as it stands, without a new message (the Resume of a notice with `action: "resume"`) |
| `session/status` | `sessionId` | |
| `session/setMode` | `sessionId, mode: "manual" \| "auto" \| "all"` | clients confirm before `auto` and `all` |
| `session/setHostAccess` | `sessionId, on` | clients confirm before turning it on |
| `timer/create` | `sessionId, everyMinutes, forMinutes?, task` | status timer (every ≥ 1 min); its row is a tool item with `timer` |
| `status/overview` | `workspaceRoots?` | chats with status entries or status timers: `entries`, `timers`, `waiting` |
| `session/thinking` | `sessionId` | `{level, levels, default, chosen}` for the current model |
| `session/setThinking` | `sessionId, level` | a level the model offers, or `null`/`"default"` |
| `session/rename` | `sessionId, title` | |
| `session/archive` / `session/restore` | `sessionId` | restore: editor only |
| `session/clear` | `sessionId` | archives it, returns the fresh session in the same folder |
| `session/delete` | `sessionId` | removes it locally and from the relay mirror |
| `session/compact` | `sessionId` | |
| `session/context` | `sessionId` | system prompt and loaded files (`/belay`) |
| `belay/offer` | `sessionId, force?` | `{offer, files, hasBelay, draft}`: `offer` when the workspace has other tools' instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`), no `BELAY.md`, and no decline since those files last changed; `force` (`/belay`) ignores the decline |
| `belay/decline` | `sessionId` | no more offers until those files change |
| `belay/draft` | `sessionId, start?, cancel?` | the proposed `BELAY.md`, written by the model in one request outside any chat: `{state: "none" \| "running" \| "done" \| "error", files, text?, error?}`; `start` begins it (once), without it the state is polled |
| `belay/save` | `sessionId, text` | writes `BELAY.md` at the workspace root, never over an existing one; `{path}` |
| `session/watchers`, `watcher/cancel` | `sessionId` / `id` | |
| `approval/respond` | `id, approved, contentHash?, hunks?` | first answer wins; `hunks`: which changes of an edit to apply |
| `edit/undo` | `sessionId, itemId` | restore a file from the snapshot taken before that write |
| `session/rewindInfo` | `sessionId, itemId` | what going back to before that user message (`rewind: true`) would do: `{text, files: [{path, action: "restore" \| "delete" \| "keep", reason?}], commands}` |
| `session/rewind` | `sessionId, itemId, files` | removes that message and everything after it, with `files: true` also puts files back; `{text, restored, kept}`; refused while the agent works |
| `hooks/list` | | `{hooks: [{event, run, match?, files?, workspace?, retry?}], problems}` |
| `memory/get`, `memory/set` | `content` | the shared memory file |
| `config/get` | `which` (`"local"` \| `"relay"`) | a config file as text, comments kept: `{which, path, text, hash, exists}`; `"relay"` goes through the relay |
| `config/check` | `which, text` | `{ok, warnings}`, or an error that says what is wrong |
| `config/set` | `which, text, baseHash?` | checked first (an invalid file is never written), refused if the file changed since `baseHash`, the old file kept as `<file>.bak-<time>` (last ten); `{hash, backup, applied: "now" \| "when-idle" \| "restart", restartNeeded?, warnings?, note}`. Local: the sidecar restarts onto it once no chat works. Relay: engines, switch hook, side model and MCP servers apply live once no chat works; `port`/`dataFile` need a relay restart |
| `audit/list` | `limit?` | |
| `pairing/issue`, `devices/list`, `devices/revoke` | | editor only |

### Session events

| `type` | Fields | Meaning |
|---|---|---|
| `item` | `item` | a transcript item was added or changed (same `id` = replace) |
| `delta` | `id, field, text` | streamed text appended to an item's `text` or `detail` |
| `status` | `status {busy, phase, line, ctx, tokPerSec, model, reading?}` | `line` is the text to show. `phase: "reading"`: the request is sent and no token has come yet; `reading {done, total, cached, pct, tokPerSec}` is there once the engine reports how far it is with the prompt (llama.cpp; `total` without the `cached` tokens); `line` then names what is read when that is clear (a file, the command output, the conversation), else just "reading…" |
| `approval` | `approval` | an approval is waiting (see below) |
| `approval-done` | `id, decision, by` | |
| `meta` | `session` | title, mode, scope (`hostAccess`), archived; `session.deleted` when deleted |
| `panel` | `entries` | the status panel |
| `turn-end` | `text, ok` | |
| `reset` | | the transcript was shortened (rewind): call `session/open` again |

Transcript items (`kind`): `user`, `assistant`, `thinking`, `notice` (`level`; `action: "resume"`
while the turn it ends can be resumed: after an error, a loop stop or `maxToolRounds`), `question`
(`text, options?, answer?`: the agent's `ask_user`; the next user message answers it) and `tool`
(`name, title, status, summary, detail?, command?, path?, diff?, imageRef? {hash, mime, bytes}, subagent?, undo?, undone?`;
sidecars up to 0.4 sent the picture inline as `image`, a data URL). A tool's `status` is `running`,
`waiting` (for an approval), `ok`, `error`, `denied` or, for a `spawn_subagent` row, `queued`: more
subagents were started than may work at once, and `summary` says its place in the line.

A subagent's session sends `item`, `delta` and `status` events (the last `status` has `busy: false`). Its
approvals come once, on the parent's chat: `toolItemId` is the subagent's row there, `sessionId` the
subagent's session and `subItemId` the row of the call in it.

Approvals: `{id, sessionId, toolItemId, kind: "edit"|"shell"|"mcp"|"screenshot"|"status", title,
summary, command?, path?, diff?, hunks?, oldContent?, newContent?, detail?, forceManual?,
contentHash, createdAtMs, expiresAtMs}`. They expire after 5 minutes. `contentHash` covers what is
approved (command, path, new content, detail such as the files of a git commit); a client may
send it back so a stale card cannot approve changed content.

## Sidecar ↔ relay

The sidecar dials out: `GET /dial-ws?id=<laptop id>&host=<name>` upgraded to a WebSocket, with
headers `x-climber-protocol`, `x-climber-features` (what the sidecar takes, comma-separated) and,
from outside the LAN, `x-climber-key` (the relay key, which the sidecar receives over the LAN;
`?key=` in the URL still works for protocol 2 sidecars and will be dropped). JSON messages:

- Frames (feature `frames`, both directions when both sides name it): a message longer than 512 Ki
  characters travels as `frames {id, i, n, part}` messages, put back together on the other side
  before it is handled. So no message size limit on the way (the relay's WebSocket limit, a proxy, a
  tunnel) can cut the link.
- relay → sidecar: `relay-hello {version, protocol, features}` (first; relays up to 0.4 name no
  features: the sidecar then uses only what they had); `forward {requestId, method, params}` (a
  device request: the sidecar runs it like an editor request, with device rules, and answers
  `forward-result {requestId, result | error}`); `api-result {requestId, result | error}`;
  `model-switched {name}`; `relay-config-changed` (engines may have changed: refresh the model list).
- sidecar → relay: `event {sessionId, event}` (broadcast to devices; approvals and questions
  trigger Web Push); `api {requestId, method, params}` for relay services: `relay/key`, `relay/version`,
  `sessions/register`, `history/*` (below), `memory/get|set`, `journal/append`,
  `audit/append|list`, `mcp/tools|call`, `models/list|switch`, `pair/issue`, `devices/list|revoke`,
  `push/send`, `config/get|check|set` (the relay config, see the RPC table; `by` names who saves).
  On the LAN the same calls work as `POST /api {method, params}`.

History: the relay keeps a copy of each chat (feature `history-sync`) as rows: one for the chat's
state (everything but `items` and `messages`), one per transcript item, one per model message, each
with a hash (SHA-256 of its JSON, 32 hex digits; `historyRows.ts`, the same file in sidecar and
relay). Pictures are blobs named by the SHA-256 of their bytes; items refer to them with `imageRef`.
After a save the sidecar sends only the difference:

| Method | Params | Result |
|---|---|---|
| `history/digest` | `id` | `{exists, state, syncHash, items: [[id, seq, hash]], messages: [hash]}`: what the relay has |
| `history/sync` | `id, meta {title, workspaceRoot, archived}, state?, remove?, upsert? [{id, seq, data, image?}], messagesFrom?, messages?, final?, syncHash?` | one batch, applied at once: items replaced by id, `messagesFrom` cuts the messages there before `messages` are appended; the last batch has `final` and the chat's `syncHash` |
| `history/blobs/missing` | `hashes` | `{missing}` |
| `history/blob/put` | `hash, mime, data` (base64) | refused unless `hash` is the bytes' SHA-256 |
| `history/blob/get` | `hash` | `{mime, data}` or `{missing: true}` |
| `history/list` | | `{sessions: [{id, title, workspace_root, archived, updated_ms, sync_hash}]}` |
| `history/get` | `id` | `{data}`: the chat as one JSON text, put together from its rows |
| `history/delete` | `id` | the copy, and pictures no copy uses any more |
| `history/put` | `id, data, title, workspaceRoot, archived` | the whole chat at once (sidecars up to 0.4; stored as rows, inline pictures as blobs) |

The digest is asked once per chat and connection. On a new connection the sidecar compares each
chat's `sync_hash` with its own and syncs the ones that differ, and uploads any picture the relay
lacks. A relay up to 0.4 gets `history/put` with the whole chat (pictures only as references); a
relay from 0.5 moves such copies to rows when it starts.

Model gateway (OpenAI-compatible, LAN or `x-climber-key`; a chat request may carry `x-climber-thinking: <level>`, which the relay turns into that engine's configured request fields, or the default level's): `/gateway/v1/*` (the active engine),
`/gateway/props`, `/gateway/side/v1/*` (the side model), `/gateway/models`.

## Device ↔ relay

- Pairing: `POST /pair/redeem {token, name}` → `{secret}` (one-time token from the QR code).
- `GET /phone-ws?device=<secret>&proto=<n>` (WebSocket). Messages from the device:
  `phone-request {requestId, method, params}` → `phone-result {requestId, result | error}`; the
  relay forwards to the laptop that owns the session (lists are merged across laptops). From the
  relay: `phone-hello`, `sidecar {online, protocol}`, `event {sessionId, event}`, `outdated`,
  `unpaired`.
- Devices may call the session methods above except editor-only ones, and only for folders an
  editor window has open (or, with `runWithoutVsCode`, folders an editor has opened before).
- `config/get|check|set` with `which: "relay"` are answered by the relay itself (also while no
  laptop is online); `which: "local"` goes to the laptop like any other request.
- HTTP with header `x-climber-device: <secret>`: `/me`, `/history`, `/history/<id>` (read-only
  copy while the laptop is offline), `/history/blob/<hash>` (a chat's picture, cached for good),
  `POST /push/subscribe`; `/vapid` for the push key.
- Close codes: 4401 not paired / revoked, 4426 protocol mismatch.
