import { randomBytes } from "node:crypto";

/** Pairing (G37): QR token valid 5 minutes, single-use. Revocation immediate. */
export const PAIRING_TTL_MS = 5 * 60 * 1000;

export interface PairingToken {
  token: string;
  deviceId: string;
  createdAtMs: number;
  used: boolean;
}

export class PairingManager {
  private tokens = new Map<string, PairingToken>();
  private revoked = new Set<string>();

  issue(deviceId: string, nowMs = Date.now()): PairingToken {
    const token: PairingToken = {
      token: randomBytes(24).toString("hex"),
      deviceId,
      createdAtMs: nowMs,
      used: false,
    };
    this.tokens.set(token.token, token);
    return token;
  }

  redeem(tokenValue: string, nowMs = Date.now()): PairingToken | null {
    const t = this.tokens.get(tokenValue);
    if (!t || t.used || nowMs - t.createdAtMs > PAIRING_TTL_MS) return null;
    t.used = true;
    return t;
  }

  revoke(deviceId: string): void { this.revoked.add(deviceId); }
  isRevoked(deviceId: string): boolean { return this.revoked.has(deviceId); }

  // TODO(GAP-3.2): QR code rendering — the token + relay address payload
  // format is decided, but the QR encoder library is not chosen yet.
  qrPayload(token: PairingToken, relayAddress: string): string {
    return `climber://pair?token=${token.token}&relay=${encodeURIComponent(relayAddress)}`;
  }
}
