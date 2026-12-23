import { createSign, createECDH, createCipheriv, randomBytes, createHmac } from "node:crypto";

/**
 * Web Push sending (G17): VAPID JWT + RFC 8291 aes128gcm payload encryption.
 * Keys provisioned via env (CLIMBER_VAPID_PRIVATE_KEY = PKCS8 PEM,
 * CLIMBER_VAPID_PUBLIC_KEY = base64url uncompressed point, CLIMBER_VAPID_SUBJECT).
 * Until provisioned, sendPush throws and the relay stays inert.
 */

export interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

function b64url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export function vapidJwt(audience: string, privateKeyPem: string, publicKeyB64: string, subject = "mailto:climber@localhost"): string {
  const header = b64url(Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT" })));
  const claims = b64url(Buffer.from(JSON.stringify({
    aud: audience, exp: Math.floor(Date.now() / 1000) + 3600, sub: subject,
  })));
  const signer = createSign("SHA256");
  signer.update(`${header}.${claims}`);
  const sig = signer.sign({ key: privateKeyPem, dsaEncoding: "ieee-p1363" });
  return `${header}.${claims}.${b64url(sig)}`;
}

// HKDF-SHA256 (RFC 5869).
function hkdfExtract(salt: Buffer, ikm: Buffer): Buffer {
  return createHmac("sha256", salt.length ? salt : Buffer.alloc(32)).update(ikm).digest();
}
function hkdfExpand(prk: Buffer, info: Buffer, length: number): Buffer {
  const out: Buffer[] = [];
  let t = Buffer.alloc(0);
  let counter = 1;
  let produced = 0;
  while (produced < length) {
    t = createHmac("sha256", prk).update(Buffer.concat([t, info, Buffer.from([counter++])])).digest();
    out.push(t);
    produced += t.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

export function encryptPayload(payload: string, sub: PushSubscription): Buffer {
  const uaPublic = fromB64url(sub.keys.p256dh);
  const authSecret = fromB64url(sub.keys.auth);
  const serverEcdh = createECDH("prime256v1");
  serverEcdh.generateKeys();
  const asPublic = serverEcdh.getPublicKey();
  const shared = serverEcdh.computeSecret(uaPublic);
  const salt = randomBytes(16);

  // RFC 8291: IKM = HKDF-Expand(HKDF-Extract(auth, ecdh), info, 32)
  const prk1 = hkdfExtract(authSecret, shared);
  const ikm = hkdfExpand(prk1, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32);
  // RFC 8188: CEK + nonce from IKM.
  const prk2 = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk2, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdfExpand(prk2, Buffer.from("Content-Encoding: nonce\0"), 12);

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const padded = Buffer.concat([Buffer.from(payload), Buffer.from([0x02])]); // last record delimiter
  const data = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, data]);
}

export async function sendPush(
  sub: PushSubscription,
  payload: object,
  vapid: { privateKeyPem: string; publicKey: string; subject?: string },
  fetchFn: typeof fetch = fetch,
  ttlSeconds = 86400,
): Promise<void> {
  const audience = new URL(sub.endpoint).origin;
  const token = vapidJwt(audience, vapid.privateKeyPem, vapid.publicKey, vapid.subject);
  const res = await fetchFn(sub.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "content-encoding": "aes128gcm",
      authorization: `vapid t=${token}, k=${vapid.publicKey}`,
      ttl: String(ttlSeconds),
    },
    body: new Uint8Array(encryptPayload(JSON.stringify(payload), sub)),
  });
  if (!res.ok) throw new Error(`push send failed: ${res.status}`);
}
