# Climber

A local-first coding agent for VS Code that runs on your own models — any OpenAI-compatible
server (llama.cpp, vLLM, Ollama, LM Studio, …). Chat in an editor tab, approve every edit and
command (or let a small side model judge commands), and follow or steer the agent from your other devices.

```
VS Code ──pipe── sidecar (laptop) ──dials out──▶ relay (your model box) ──▶ model engines
 chat tab          agent loop, tools,              model gateway, MCP tools,      llama.cpp, vLLM, …
 diffs, approvals  sessions, approvals             device bridge, store, push
                                                        ▲
                                   devices (PWA) ───────┘  paired by QR code
```

- **Agent**: native tool calling with streaming; reads, searches, edits (diff review per change,
  Undo), runs shell commands, uses MCP tools, asks you questions (answer buttons, push), spawns
  subagents, sets timers/watchers, keeps a status panel, looks at screenshots (vision models).
  A network drop is waited out and a failed turn tried again (then Resume); there is no fixed limit
  of rounds: a loop check, with the side model as judge, stops an agent that goes round in circles.
  Context files: `BELAY.md` and `.climber/*.md` (without `BELAY.md`, other tools' `AGENTS.md`,
  `CLAUDE.md`, `GEMINI.md` or `.cursorrules`; Climber offers once to write a `BELAY.md` from them);
  skills in `.climber/skills/<name>/SKILL.md`.
- **Approvals**: manual by default; per session "auto" (edits apply, commands go to the side model,
  anything unclear asks; git commit/push always ask). Each approval is bound to its exact content,
  single-use, expires after 5 minutes; the first answer from VS Code or a device wins.
- **Relay** (optional): one place for model engines and switching, MCP tool servers, your devices,
  session history, memory and the audit log. Without a relay the sidecar talks to model endpoints
  directly (no device, no gateway tools).

## Install

Each [release](https://github.com/Metaby/climber/releases) has the VS Code extension as a `.vsix`
(`code --install-extension climber-vscode-vX.Y.Z.vsix`); the relay and device app run from a
checkout of the same tag. From source:

```bash
git clone https://github.com/Metaby/climber && cd climber
npm install
npm run build            # sidecar, extension (bundles the sidecar and chat UI), relay, device app
npm test
node extension/scripts/install.mjs   # into ~/.vscode/extensions, then "Developer: Reload Window"
```

Requires Node.js 22+ (the extension falls back to VS Code's runtime if `node` is not on PATH).

## Configure

### Laptop: `~/.climber/config.json`

Run **Climber: Open Config** in VS Code; it creates the file from [`config.example.jsonc`](config.example.jsonc).

| Key | Meaning |
|---|---|
| `relay.url` / `relay.publicUrl` | Your relay: LAN address first, public HTTPS address as fallback |
| `models` | Without a relay: OpenAI-compatible base URLs, the first that answers is used |
| `apiKey` | Bearer key for those endpoints |
| `sideModel` | Small model for titles and auto approval (`false` = off; with a relay, the relay's is used) |
| `compactionThreshold`, `maxParallelSubagents` | Defaults (a relay can set them per model) |
| `maxToolRounds` | Unset: no fixed limit of rounds per turn (the loop check stops a stuck agent); a number sets one |
| `shell` | `auto`, `bash`, `powershell`, `sh` or a path |
| `hooks` | Your own commands at fixed moments (see Hooks); none by default |
| `runWithoutVsCode` | Default `false`: the sidecar pauses running turns and exits 20 s after the last VS Code window closes. `true`: it keeps running, and the device can use every folder VS Code has opened before |
| `workspaces` | With `runWithoutVsCode`: more folders the device may use |

Per-model settings on the relay (`relay.config.json`, per engine or in `models.defaults`):
`contextSize`, `compactionPct`, `maxParallelSubagents`, `vision`, and `subagentMode`: while
subagents run, the main agent `"wait"`s for their reports (default) or `"continue"`s and gets each
report later.

`maxParallelSubagents` is how many subagents work at the same time, across all chats. The agent may
start more: the others wait in a queue and run in the order they were started, each as soon as a
place is free. With `1` they work one after the other. **Open** on a subagent's row shows its own chat,
live, with its approvals; **Stop** there ends only that subagent (or takes it out of the queue).

Workspace rules: the device can only start or continue chats in a folder that a VS Code window has
open. When one of several windows closes, only that window's running chats pause (they resume when the
folder is opened again); the others go on. With `runWithoutVsCode`, nothing pauses. After a reboot,
opening VS Code once starts the sidecar again, or start it yourself with `node <extension>/dist/sidecar/index.js`.

VS Code settings: `climber.configFile` (another path) and `climber.nodePath`.

### Hooks

Hooks run your own commands at fixed moments. Nothing runs unless you add it to `~/.climber/config.json`
(commented examples in [`config.example.jsonc`](config.example.jsonc)); `/hooks` shows what is active.

| Moment | When | If it fails |
|---|---|---|
| `beforeCommand` | Before a shell command | The command is refused and the agent is told why; if the hook itself breaks or times out, you decide |
| `afterEdit` | After a file is written (formatter, type check) | The agent sees the output |
| `turnEnd` | The agent is done and changed files | With `retry`, the agent gets the output and goes on, at most that many times |
| `needsYou` | An approval or a question waits | Noted in the audit log |

Hooks in a project folder are ignored on purpose: they would run without approval. A hook can never
approve anything. Hooks run on the laptop with the same reduced environment as shell commands. A hook
such as `npm test` runs the project's code, including what the agent just wrote, without asking.

### Relay: `relay.config.json`

See [`relay/relay.config.example.jsonc`](relay/relay.config.example.jsonc): engines with per-model
settings (including **thinking levels**: per engine, the request fields each level sends), the **switch hook** (HTTP request or command, with `{name}` `{switch}` `{label}`
placeholders) that `/model` uses, the side model, and **MCP servers**: `stdio` (any MCP server
process), `http` (any Streamable-HTTP MCP server), and the built-ins `searxng` and `fetch`, each
optionally limited to some engines.

Run it: `node relay/dist/index.js` from a folder with `relay.config.json` and the PWA files in
`./phone` (copy `phone/*`). For devices and away-from-home use, put a TLS reverse proxy in front.
Paths that must reach the relay without any other login: `/dial-ws`, `/gateway/*` (the relay checks
its own key), `/manifest.webmanifest` and the icons (needed to install the PWA). Everything else can
sit behind an extra login if you have one.

### Device

**Climber: Pair Device** (or `/pair` in a VS Code chat) shows a QR code (one-time, 5 minutes). Scan it, open the page, then "Add to
Home Screen". Unpair devices in the same panel; they are disconnected at once.

## Security model

- The VS Code ↔ sidecar pipe is local and unauthenticated (two processes of the same user).
- The sidecar dials out to the relay; it is trusted from the LAN or with the relay key, which it
  receives only over the LAN. Devices need a device secret from pairing.
- File tools are confined to the workspace (symlinks out are refused); shell commands run in the
  workspace with an allowlisted environment and need approval; installs, paths outside the
  workspace and git commands that change history or remotes or discard work always ask, even in
  auto mode. "Allow all" (`/allowall`, per chat, confirmed) is the deliberate exception: nothing
  asks except changes to Climber's own settings and failed hooks. These checks read the command text: they are a guard, not an OS-level sandbox, and do
  not see what a script or program does once it runs.
- Scope (`/scope` or the header chip, per chat, confirmed): "project" (default) keeps the agent in
  the project folder; "computer" lifts that boundary for that chat only.
- Every applied edit keeps a snapshot for Undo and rewind (laptop, 7 days). A rewind puts back only
  files that nobody else changed since; effects of shell commands stay.
- Climber's own settings (`~/.climber`) are never changed without asking, also with scope "computer" in auto mode.
- `/config-local` and `/config-relay` open the laptop's and the workstation relay's config for
  editing (VS Code: an editor tab; the device: an editor, also from its menu, and the relay's works
  with the laptop offline). Saving checks the file first and keeps a backup; the laptop's sidecar
  restarts onto a new config, and the relay applies one live, once no chat is working. The agent
  reads both with secrets masked (`read_config`) and proposes changes (`edit_config`) that always
  ask you, also in allow-all mode.
- The relay key travels in the `x-climber-key` header; the parts check each other's protocol
  number (`docs/PROTOCOL.md`).

## Slash commands

`/clear` `/rename` `/compact` `/rewind` `/model` `/belay` `/memory` `/config-local` `/config-relay` `/status` `/timer every 5m for 2h <task>` `/watchers` `/hooks` `/audit` `/pair` `/version` `/id` `/think [level]` `/auto` `/allowall` `/manual` `/scope [project|computer]`
— type `/` for suggestions with explanations, or tap the command hint under the input for the list.

## Repository

`sidecar/` agent runtime · `extension/` VS Code extension · `relay/` relay server · `phone/` PWA and
the chat UI shared with VS Code · `docs/` notes (`PROTOCOL.md`: the wire
protocol, for other clients; `GAPS.md`: what is open).

## Versions

One version for the whole repository ([SemVer](https://semver.org/), see [CHANGELOG.md](CHANGELOG.md));
`/version` shows what each part runs. Which parts can talk to each other is the separate protocol
number (`docs/PROTOCOL.md`).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE).
