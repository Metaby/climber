/**
 * Climber wire protocol version (VS Code ↔ sidecar, sidecar ↔ relay, device ↔ relay).
 * Bump PROTOCOL when messages change incompatibly; every part accepts the previous one
 * (MIN_PROTOCOL) for one release (spec G36: relay upgraded first). Keep in sync with
 * relay/src/protocol.ts, extension/src/client.ts and phone/app.js (a relay test checks).
 * History: 2 = first public shape (no explicit number sent); 3 = explicit numbers,
 * questions (ask_user), undo, host access.
 */
export const PROTOCOL = 3;
export const MIN_PROTOCOL = 2;
