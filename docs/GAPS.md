# What works, and what is still open

State on 2026-12-23. Decisions behind it: `MVP-SPEC.md` (see "Revisions"); wire format:
`docs/PROTOCOL.md`. Tests: `npm test`.

## Works

**Agent**: native OpenAI tool calls with streamed answer and thinking; full history every turn;
system prompt with `BELAY.md`, `.climber/*.md`, legacy instruction files (migration offer), skills,
memory and the gateway tools' instructions.

**Tools**: list/read/find/search, write/edit (read-before-write guard, unique match, snapshot for
Undo), shell (Git Bash or PowerShell, timeout, cancel), remember, skills, MCP tools from the relay
(read-only ones without approval; write tools need approval bound to tool + arguments),
`ask_user` (questions with answer buttons and push), `attach_image` (shows a workspace image in
the chat and to vision models), subagents (parallel up to the per-model limit,
the rest in one queue for all chats; each with its own chat to open and stop;
per model "wait" for reports, the default, or "continue" with reports arriving later), timers and
watchers (time, file, process, URL; notify only; persisted; queued while busy or paused), status
panel (`update_status`; periodic updates as status timers, `/timer`, with a Status overview in VS Code and on the device), screenshots (vision models; project windows
free: this workspace's VS Code window, programs from inside the workspace, localhost browser
tabs; others approved for that exact window outside auto mode; ephemeral unless `store`; asking for a window named like a workspace image attaches the file).

**Robustness**: the write guard remembers the agent's file reads across sidecar restarts; a VS
Code window that finds an older sidecar while an agent works waits until it is idle before
replacing it; the extension keeps reconnecting after a lost connection; the status line shows a
live tokens/s figure, the progress of long tool calls and, with llama.cpp engines, how far the model is
with reading, and what it reads when that is clear: a file, a command's output, the conversation
again after an engine restart (percent and tokens/s); devices say clearly when no VS Code
window is connected.

**Approvals**: manual by default; auto per session after a confirmation (chip or `/auto`): edits
apply, commands go to the side model; unclear verdicts, outside paths, installs and git commands
that change history or remotes always ask. Content-bound (git commits to their staged files, pushes
to remote + branch + commits, re-checked before running), single-use, 5-minute expiry pauses the
task, first decision wins across VS Code and device, decider recorded. Edits can be accepted per
change in the chat card (VS Code and device) and in the diff editor. Applied edits can be undone, also those of subagents (from the subagent's row).

**Rewind**: from any of your messages (button next to it, or `/rewind`) the chat goes back to before
it, also across compactions, and on request the files Climber edited since (subagents included).
Files changed by anyone else since, and effects of commands, stay and are listed.

**Hooks**: the user's commands before a shell command, after an edit, at the end of a turn and when
the agent waits for the user; only from the personal config, none by default; `/hooks` lists them.

**Scope** ("host access" internally): per-session opt-in "computer" (`/scope`, confirmed; red chip): file tools may leave the
workspace, commands get the full environment; inherited by subagents; audited.

**Recovery**: workstation unreachable: the turn waits and retries (backoff up to 30 s). VS Code
closed or a folder removed from a window: that folder's running turns pause and resume when it is
open again (other windows go on). Sidecar crash: the interrupted turn resumes; the journal names a
tool call that may have run partially. Outdated sidecar: replaced on connect (newer build wins).
Optional `runWithoutVsCode`: the sidecar stays up without VS Code.

**Sessions & clients**: working copies on the laptop, mirrored to the relay (device reads them while
the laptop is offline; a laptop restores mirrored sessions of its own folders). New, renamed,
archived and deleted chats show up in every window and on the device at once. Chat tabs restore
after reload; archived chats are listed and restorable. Titles from the side model; context usage
from real token counts with auto-compaction. `/clear` archives and starts fresh; chats can be
archived and deleted from VS Code and the device. All slash commands in both clients, with a
command list (tap the hint under the input); `/id` with a copy button.

**Device & relay**: QR pairing (one-time, 5 minutes), device list with immediate revocation;
device secret for the WebSocket and history. Web Push for approvals and questions (PNG icon and
badge). Several laptops per relay. Sidecar dial-out from the LAN, or through the public endpoint
with the relay key in a header. The device app loads fresh files when online and opens from a
cached copy offline. Protocol numbers on every link with clear "update X" messages. Audit log on
the relay (approvals, shell commands, applied diffs, undo, scope changes, screenshots, pairing,
memory edits).

**Generic setup**: nothing installation-specific in the code: laptop `~/.climber/config.json`,
relay `relay.config.json` (engines with per-model settings incl. `subagentMode`, switch hook, side
model, MCP servers of any kind). `/model` lists the engines and switches through the hook, with a
quick test afterwards.

## Open

- **Confirmed by hand** (2026-12-23): end to end on the workstation (LAN and public endpoint),
  push notifications that close once answered, questions, `/version`, scope "computer" (then "host access"), `read_chat`,
  the approval tags, images in the chat.
- **Not yet tried by hand**: rewind and hooks with a real model, Undo (also of subagent edits), steering a running turn,
  `subagentMode: "continue"` with a real model.
- **Background subagents** (`subagentMode: "continue"`) do not continue after a sidecar restart:
  their row is marked interrupted and the main agent is told, so it can start them again.
- **Rewind** needs a chat started after the feature was added, and the laptop that has its snapshots.
- **Browser tabs** other than localhost are matched by window title; outside auto mode they ask.
- Reading a browser's address bar works in Chromium browsers and Firefox on Windows only.
- **Screenshots** are Windows-only. Window captures of Chrome (when its window is hidden) and
  of the new Paint/Photos come back black; Climber does not detect that yet. `attach_image` is
  the reliable way to show rendered images.
- Background processes the agent starts (dev servers) are not tracked; they keep running until
  the agent or the user stops them.
- **After the MVP**: OS-level sandbox (container-based), ACP adapter, a stricter pipe ACL, dropping
  `?key=` on the relay (next release).
