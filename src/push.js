// Sends notifications to phones the way browsers expect them: RFC 8291 hides what is inside from Apple and Google, RFC 8292
// proves that this relay sent it. The car has sealed the text before, so this relay can't read it either.

const utf8 = new TextEncoder();
const ECDH = { name: "ECDH", namedCurve: "P-256" };
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const CONTACT = "https://github.com/sakromera/OzO-BYD-Apps";
const TRIES_AFTER_MS = [0, 3000, 15000];

// Where browsers get their notifications from. Nothing else is ever contacted.
const SERVICES = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

const toText = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const toBytes = text => Uint8Array.from(atob(String(text).replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

function joined(...parts) {
  const all = parts.map(part => typeof part === "string" ? utf8.encode(part) : part);
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The key pair with which a car's notifications are signed. Phones only accept the ones signed with it. */
export async function newSender() {
  const pair = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
  return {
    publicKey: toText(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey)
  };
}

/** Where to reach a phone, from what its browser told the page. Null if that can't be right. */
export function phoneAddress(subscription) {
  try {
    const { endpoint, keys } = subscription;
    const url = new URL(endpoint);
    const isRight = url.protocol === "https:" && !url.port && SERVICES.test(url.hostname) && endpoint.length <= 1000 &&
      toBytes(keys.p256dh).length === 65 && toBytes(keys.auth).length === 16;
    return isRight ? { endpoint, p256dh: keys.p256dh, auth: keys.auth } : null;
  } catch (_) {
    return null;
  }
}

async function derive(salt, secret, info, length) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt, info: typeof info === "string" ? utf8.encode(info) : info };
  return new Uint8Array(await crypto.subtle.deriveBits(params, key, length * 8));
}

async function encrypt(phone, text) {
  const theirs = toBytes(phone.p256dh);
  const own = await crypto.subtle.generateKey(ECDH, true, ["deriveBits"]);
  const ownPublic = new Uint8Array(await crypto.subtle.exportKey("raw", own.publicKey));
  const theirKey = await crypto.subtle.importKey("raw", theirs, ECDH, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirKey }, own.privateKey, 256));
  const secret = await derive(toBytes(phone.auth), shared, joined("WebPush: info\0", theirs, ownPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const aes = await crypto.subtle.importKey("raw", await derive(salt, secret, "Content-Encoding: aes128gcm\0", 16), "AES-GCM", false, ["encrypt"]);
  const iv = await derive(salt, secret, "Content-Encoding: nonce\0", 12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, joined(text, [2])));
  // The header: salt, record size 4096, and our public key with its length
  return joined(salt, [0, 0, 16, 0, ownPublic.length], ownPublic, sealed);
}

async function signature(sender, audience) {
  const part = obj => toText(utf8.encode(JSON.stringify(obj)));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const claims = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: audience, exp, sub: CONTACT });
  const key = await crypto.subtle.importKey("jwk", sender.privateKey, ECDSA, false, ["sign"]);
  const signed = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8.encode(claims));
  return `vapid t=${claims}.${toText(new Uint8Array(signed))}, k=${sender.publicKey}`;
}

/**
 * Sends one notification: "taken", "refused", or "gone" if the phone no longer takes any, so that its address can go.
 * Another one with the same [topic] replaces it if the phone hasn't got it yet. [testUrl] stands in for Apple and Google
 * in our tests.
 */
export async function notify(sender, phone, text, { topic, keepSeconds, testUrl }) {
  const url = new URL(phone.endpoint);
  const to = testUrl ? testUrl + url.pathname : phone.endpoint;
  for (const waitMs of TRIES_AFTER_MS) {
    if (waitMs) await new Promise(done => setTimeout(done, waitMs));
    try {
      const res = await fetch(to, {
        method: "POST",
        headers: {
          "Authorization": await signature(sender, url.origin), "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream", "TTL": String(keepSeconds), "Urgency": "high", "Topic": topic
        },
        body: await encrypt(phone, text),
        signal: AbortSignal.timeout(10000)
      });
      await res.body?.cancel();
      if (res.ok) return "taken";
      if (res.status === 404 || res.status === 410) return "gone";
      if (res.status < 500 && res.status !== 429) break; // another try won't change that
    } catch (_) {}
  }
  return "refused";
}
