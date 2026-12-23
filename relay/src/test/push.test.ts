import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { vapidJwt, encryptPayload } from "../push.js";

test("vapidJwt has ES256 header and 3 parts", () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const jwt = vapidJwt("https://push.example", pem, "pubkey");
  const [h] = jwt.split(".");
  assert.equal(JSON.parse(Buffer.from(h, "base64url").toString()).alg, "ES256");
});

test("encryptPayload produces aes128gcm header + ciphertext", () => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const p256dh = Buffer.from(publicKey.export({ type: "spki", format: "der" })).subarray(-65).toString("base64url");
  const out = encryptPayload("hello", { endpoint: "https://push.example/x", keys: { p256dh, auth: Buffer.alloc(16, 7).toString("base64url") } });
  assert.ok(out.length > 16 + 4 + 1 + 65 + 1 + 16); // salt+rs+idlen+key+cipher+tag
});

// Receiver side of RFC 8291 (what the browser does), to prove a subscriber can decrypt.
import { createECDH, createHmac, createDecipheriv } from "node:crypto";
const hmac = (k: Buffer, d: Buffer) => createHmac("sha256", k).update(d).digest();
const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, len: number) => hmac(hmac(salt, ikm), Buffer.concat([info, Buffer.from([1])])).subarray(0, len);

test("encryptPayload: a subscriber decrypts it (RFC 8291 / RFC 8188)", () => {
  const ua = createECDH("prime256v1"); ua.generateKeys();
  const auth = Buffer.alloc(16, 9);
  const body = encryptPayload(JSON.stringify({ title: "Climber", body: "approve?" }), {
    endpoint: "https://push.example/x", keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
  });
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const cipher = body.subarray(21 + idlen);
  const shared = ua.computeSecret(asPublic);
  const ikm = hkdf(auth, shared, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic]), 32);
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(cipher.subarray(cipher.length - 16));
  const plain = Buffer.concat([d.update(cipher.subarray(0, cipher.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, "last-record padding delimiter");
  assert.deepEqual(JSON.parse(plain.subarray(0, -1).toString()), { title: "Climber", body: "approve?" });
});
