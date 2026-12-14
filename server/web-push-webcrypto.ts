import type { Env, PushSender, PushSubscriptionRecord } from "./index";

const encoder = new TextEncoder();
const b64url = (bytes: Uint8Array) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

function fromB64url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", asArrayBuffer(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: asArrayBuffer(salt), info: asArrayBuffer(info) }, key, length * 8);
  return new Uint8Array(bits);
}

function allowedPushEndpoint(endpoint: string): URL {
  const url = new URL(endpoint);
  const host = url.hostname.toLowerCase();
  const supported = host === "fcm.googleapis.com"
    || host === "web.push.apple.com"
    || host === "push.apple.com"
    || host.endsWith(".push.services.mozilla.com")
    || host.endsWith(".notify.windows.com");
  if (url.protocol !== "https:" || !supported) throw new Error("Fournisseur de notifications push non pris en charge.");
  return url;
}

async function encryptPayload(subscription: PushSubscriptionRecord, payload: string): Promise<Uint8Array> {
  const uaPublic = fromB64url(subscription.p256dh);
  const authSecret = fromB64url(subscription.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length < 16) {
    throw new Error("Clés d’abonnement push invalides.");
  }

  const uaKey = await crypto.subtle.importKey("raw", asArrayBuffer(uaPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const asKeyPair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" } as { name: string; namedCurve: string },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const exportedPublic = (await crypto.subtle.exportKey("raw", asKeyPair.publicKey)) as ArrayBuffer;
  const asPublic = new Uint8Array(exportedPublic);
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaKey } as { name: string; public: CryptoKey },
    asKeyPair.privateKey,
    256,
  ));

  // RFC 8291: derive input keying material using the subscription auth secret.
  const keyInfo = concat(encoder.encode("WebPush: info\0"), uaPublic, asPublic);
  const inputKeyMaterial = await hkdf(sharedSecret, authSecret, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(inputKeyMaterial, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(inputKeyMaterial, salt, encoder.encode("Content-Encoding: nonce\0"), 12);

  // 0x02 marks the final record; Web Push permits an empty padding prefix.
  const plaintext = concat(encoder.encode(payload), new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey("raw", asArrayBuffer(cek), { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: asArrayBuffer(nonce), tagLength: 128 }, aesKey, asArrayBuffer(plaintext)));

  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096);
  return concat(salt, recordSize, new Uint8Array([asPublic.length]), asPublic, ciphertext);
}

async function createVapidToken(endpoint: URL, env: Env): Promise<string> {
  const publicKey = env.VAPID_PUBLIC_KEY?.replace(/^"|"$/g, "");
  const privateKey = env.VAPID_PRIVATE_KEY?.replace(/^"|"$/g, "");
  if (!publicKey || !privateKey) throw new Error("Clés VAPID non configurées.");
  const publicBytes = fromB64url(publicKey);
  if (publicBytes.length !== 65 || publicBytes[0] !== 4) throw new Error("Clé publique VAPID invalide.");

  const header = b64url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(encoder.encode(JSON.stringify({
    aud: endpoint.origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: env.VAPID_EMAIL?.replace(/^"|"$/g, "") || "mailto:admin@chopmboa.cm",
  })));
  const unsignedToken = `${header}.${claims}`;
  const signingKey = await crypto.subtle.importKey("jwk", {
    kty: "EC",
    crv: "P-256",
    x: b64url(publicBytes.slice(1, 33)),
    y: b64url(publicBytes.slice(33, 65)),
    d: privateKey,
    key_ops: ["sign"],
    use: "sig",
    ext: true,
  }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, asArrayBuffer(encoder.encode(unsignedToken)));
  return `${unsignedToken}.${b64url(new Uint8Array(signature))}`;
}

export function createWebCryptoPushSender(env: Env): PushSender | undefined {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return undefined;
  const vapidPublicKey = env.VAPID_PUBLIC_KEY;
  return async (subscription, payload) => {
    const endpoint = allowedPushEndpoint(subscription.endpoint);
    const [body, token] = await Promise.all([
      encryptPayload(subscription, payload),
      createVapidToken(endpoint, env),
    ]);
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `vapid t=${token}, k=${vapidPublicKey.replace(/^"|"$/g, "")}`,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": "3600",
        "Urgency": "high",
      },
      body: asArrayBuffer(body),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`Push service responded with HTTP ${response.status}.`), { statusCode: response.status });
    }
  };
}
