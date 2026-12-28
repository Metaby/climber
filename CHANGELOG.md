# Changelog

All notable changes to Climber. Versions follow [Semantic Versioning](https://semver.org/);
before 1.0 a minor version may change behaviour or the protocol.

## [0.5.5] - 2026-12-28

- 0.5.5: the status line names what the model is reading
- CI: checkout and setup-node v7 (Node 24); the version check ignores the workflows and the scripts

## [0.5.4] - 2026-12-27

- 0.5.4: a broken or oversized message ends only its own link, not the relay

## [0.5.3] - 2026-12-27

- 0.5.3: subagents wait in a queue and open as their own chat; the status line shows the model reading the prompt; progress bars only for measured progress

## [0.5.2] - 2026-12-27

- 0.5.2: /pair in VS Code chats, copy the pairing link; the public check finds unknown keys

## [0.5.1] - 2026-12-25

- Dates and times in the system's format (17:54, not 05:54 PM)
- Versioning: every change raises the version (release.mjs next patch|minor); npm test enforces it
- History copy on the relay as rows: only changes are sent, pictures once; framed link
- Recover from failed model requests, a loop check instead of 80 rounds, BELAY.md migration outside the chat
- /config-local and /config-relay: edit Climber's config files from Climber

## [0.4.0] - 2026-12-24

- Status view: no pulse in the sidebar; right-click to dismiss entries
- Recompute the progress of status entries saved before the leading-percentage rule
- Status view as cards; percentages are progress only at the start of a line
- Periodic updates only as status timers; /status shows the status history
- Timestamps in chats
- Status timer checks are not mirrored to the relay history
- Status display: short timer names, progress bars, a slow pulse, no duplicate rows
- Status timers and a status overview of all chats
- Allow all: a third approval mode where nothing asks
- Scope chip (project / computer) instead of host access; mode and scope before the first message
- Thinking chip in a new chat before the first message
- Thinking level per chat, configured per engine on the relay
- /rename for chats, plus Rename in the VS Code chat list and the device's chat menu
- Rewind to before a message (chat and files), and hooks: your own commands at fixed moments
- Fix edits in files with Windows line endings, close gaps in the auto-mode checks, keep the prompt start stable during a turn
- Archived chats can be restored from the device
- Chats that need you: badges, markers, notification opens the chat; grouped and searchable chat list
- Context usage updates while the model is still generating
- The send button reads Steer while the agent works
- Steering while the agent works, visible images, clearer approval tags, no duplicate command
- Question answers as a stacked full-width list instead of floating buttons
- read_chat: chats of the same project without approval
- read_chat: read another chat by its ID, with approval each time
- Tool rows show subtly when auto mode or the side model approved them
- CONTRIBUTING: how to choose the release step
- release.mjs: check the git identity before changing any file
- One version for the whole repo, /version, release script and GitHub Releases
- Thinking block follows the generation to its end when open
- Device and chat tab: typing / suggests the matching commands with their explanations
- Diagnostics for "devices see no open folder": window log, clients/list, clearer device note
- Device wording, clear "no VS Code window" hint, background subagents after restart, undo for subagent edits
- Extension: never give up reconnecting; installs no longer delete folders open windows run from
- Spec: screenshot approvals in auto mode, image files attached directly
- Screenshots without pointless approvals; never restart a busy sidecar for an update
- Write guard remembers file reads across sidecar restarts
- Live tokens/s while the model is still generating
- Remove old code; license holder; checks that keep the public repo clean
- Climber: local-first coding agent for VS Code on your own models
