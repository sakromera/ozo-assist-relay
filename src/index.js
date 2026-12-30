import { DurableObject } from "cloudflare:workers";
import { WEBUI_HTML } from "./webui.js";

const CAR_ID_RE = /^[a-z0-9-]{6,32}$/;
const MAX_BODY_BYTES = 32768;
const DAY_MS = 86400000;
const SCHEDULE_GRACE_MS = 5 * 60 * 1000;

// All cars share one free daily allowance, so none may use up much of it. Far more than normal use needs.
const MAX_PHONE_REQUESTS_PER_DAY = 5000;
const MAX_CAR_MESSAGES_PER_DAY = 15000;
const MAX_STATUSES_PER_DAY = 8000;
const MAX_PHONE_SOCKETS = 10;
const MAX_KEPT_CHARS = 16384; // of a status or an answer. A real one has about 3000.
const MAX_SEALED_REQUEST_CHARS = 65536;

// Keeps the page on the phone, so that it opens at once and without signal. A newer one is fetched meanwhile and shows the
// next time. Android can also share a place with OzO by opening its page with the place in the address. That stays on the
// phone, too: without this, the relay would see it.
const SERVICE_WORKER = `const page = self.registration.scope;
const fetchPage = () => fetch(page, { cache: "no-store" });
async function keep(res) {
  if (!res.ok || res.redirected) return;
  const copy = res.clone(); // before the browser starts to read it
  await (await caches.open("page")).put(page, copy);
}
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(Promise.all([self.clients.claim(), fetchPage().then(keep).catch(() => {})])));
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.mode !== "navigate") return;
  if (url.search.includes("shared_")) {
    e.respondWith(Response.redirect(url.pathname + "#share=" + encodeURIComponent(url.search), 302));
  } else if (url.origin + url.pathname.replace(/\\/$/, "") === page) {
    const newest = fetchPage();
    e.waitUntil(newest.then(keep).catch(() => {}));
    e.respondWith(caches.match(page).catch(() => null).then(kept => kept || newest));
  }
});
`;

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="44" fill="#080e1c"/><circle cx="96" cy="96" r="64" fill="none" stroke="#38bdf8" stroke-width="10" opacity="0.28"/><circle cx="96" cy="96" r="46" fill="none" stroke="#38bdf8" stroke-width="8"/><circle cx="96" cy="96" r="18" fill="#10b981"/></svg>`;

function jsonResp(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

/** The page holds the key to the car, so it runs no script but its own and sends nothing anywhere else. */
function pageResp(html, url) {
  const nonce = randomHex(16);
  const sockets = `wss://${url.host}` + (url.protocol === "http:" ? ` ws://${url.host}` : ""); // http: only while developing
  return new Response(html.replace("<script>", `<script nonce="${nonce}">`), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
        `img-src 'self' data:; connect-src 'self' ${sockets}; manifest-src 'self'; worker-src 'self'; ` +
        `base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
    }
  });
}

function dailyLimitResp() {
  const retryAtMs = (Math.floor(Date.now() / DAY_MS) + 1) * DAY_MS;
  const resp = jsonResp(429, {
    ok: false, error: "DAILY_LIMIT", retryAtMs,
    message: "This car has used up its share of the relay for today. On the same Wi-Fi, the remote still works."
  });
  resp.headers.set("Retry-After", String(Math.ceil((retryAtMs - Date.now()) / 1000)));
  return resp;
}

function extractBearer(req) {
  const h = req.headers.get("Authorization") || "";
  if (!h.toLowerCase().startsWith("bearer ")) return "";
  return h.slice(7).trim();
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Hex(keyStr, msgStr) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(keyStr),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msgStr));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(byteLen) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqualHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function cacheSnapshot(state, lastSeenMs) {
  return {
    ok: true, snapshotOnly: true, lastSeenMs,
    carId: state.carId,
    daemonConnected: state.daemonConnected,
    simulatorMode: state.simulatorMode,
    remoteReadOnlyWhileDriving: state.remoteReadOnlyWhileDriving,
    telemetry: state.telemetry,
    capabilities: state.capabilities,
    gps: state.capabilities?.parked === true ? state.gps : null,
    parkingPin: state.parkingPin,
    leftOpenItems: state.leftOpenItems,
    tpmsAdvisory: state.tpmsAdvisory,
    keepClimate: state.keepClimate,
    liveCharge: state.liveCharge
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/icon.svg") {
      return new Response(ICON_SVG, {
        headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=86400" }
      });
    }

    if (path === "/sw.js") {
      return new Response(SERVICE_WORKER, {
        headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" }
      });
    }

    if (path === "/manifest.json") {
      return jsonResp(200, {
        name: "OzO Assist Remote",
        short_name: "OzO Remote",
        start_url: "/",
        display: "standalone",
        background_color: "#070b14",
        theme_color: "#070b14",
        icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }]
      });
    }

    if (path === "/" || path === "/index.html") {
      return new Response(
        `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>OzO Assist Relay</title><style>body{font-family:sans-serif;background:#070b14;color:#f1f5f9;max-width:460px;margin:40px auto;padding:20px;line-height:1.5}code{background:#16213a;padding:2px 6px;border-radius:6px;color:#38bdf8}</style><h2>OzO Assist Cloud Relay</h2><p>Relay is running. Scan the QR code in <b>OzO Assist &rarr; Settings &rarr; Phone Remote</b> on your BYD to open your car's WebUI at <code>/c/&lt;carId&gt;</code>.</p>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    // Car outbound WebSocket: /ws/car/<carId>
    const wsMatch = path.match(/^\/ws\/car\/([a-z0-9-]{6,32})$/);
    if (wsMatch) {
      const carId = wsMatch[1];
      const stub = env.CAR_DO.get(env.CAR_DO.idFromName(carId));
      return stub.fetch(request);
    }

    // Phone PWA page: /c/<carId>
    const pageMatch = path.match(/^\/c\/([a-z0-9-]{6,32})\/?$/);
    if (pageMatch && request.method === "GET") {
      const carId = pageMatch[1];
      return pageResp(WEBUI_HTML.replace('href="/manifest.json"', `href="/c/${carId}/manifest.json"`), url);
    }

    // Phone real-time WebSocket: /c/<carId>/ws
    const phoneWsMatch = path.match(/^\/c\/([a-z0-9-]{6,32})\/ws$/);
    if (phoneWsMatch) {
      const carId = phoneWsMatch[1];
      const stub = env.CAR_DO.get(env.CAR_DO.idFromName(carId));
      return stub.fetch(request);
    }

    // Per-car PWA manifest with Web Share Target so Google Maps / WhatsApp pins send straight to BYD nav
    const manMatch = path.match(/^\/c\/([a-z0-9-]{6,32})\/manifest\.json$/);
    if (manMatch && request.method === "GET") {
      const carId = manMatch[1];
      return new Response(
        JSON.stringify({
          name: "OzO Assist Remote",
          short_name: "OzO Remote",
          start_url: `/c/${carId}`,
          display: "standalone",
          background_color: "#070b14",
          theme_color: "#070b14",
          icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
          share_target: {
            action: `/c/${carId}`,
            method: "GET",
            params: {
              title: "shared_title",
              text: "shared_text",
              url: "shared_url"
            }
          }
        }),
        { headers: { "Content-Type": "application/manifest+json; charset=utf-8" } }
      );
    }

    // Phone API calls: /c/<carId>/api/...
    const apiMatch = path.match(/^\/c\/([a-z0-9-]{6,32})(\/api\/[a-z0-9_-]+)$/);
    if (apiMatch) {
      const carId = apiMatch[1];
      if (!CAR_ID_RE.test(carId)) return jsonResp(400, { ok: false, error: "INVALID_CAR_ID" });
      const stub = env.CAR_DO.get(env.CAR_DO.idFromName(carId));
      return stub.fetch(request);
    }

    return jsonResp(404, { ok: false, error: "NOT_FOUND" });
  }
};

/**
 * One per car. Cars from OzO Assist 1.3.0 on talk to their phones in sealed messages that this relay can't read:
 * /api/sealed, "sealed", "sealed_res" and "sealed_state". Everything else that carries a token, a command or a readable
 * state is for older cars and can go once none of them is left.
 */
export class CarRelayDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pendingRpcs = new Map();
    this.wsTickets = new Map(); // single-use 60s read-only WS tickets -> expiresAtMs
    this.usage = null;
    this.keepMs = (Number(env.KEEP_DAYS) || 30) * DAY_MS;
  }

  /** Counts one phone request or car message. True once this car has used up its share of the day. */
  async overLimit(who, max) {
    const day = Math.floor(Date.now() / DAY_MS);
    if (this.usage?.day !== day) {
      const kept = await this.ctx.storage.get("usage");
      this.usage = kept?.day === day ? kept : { day, phone: 0, car: 0 };
    }
    const count = ++this.usage[who];
    if (count > max) return true;
    // The object forgets the rest when it sleeps. For the car that's fine: its messages cost a 20th of a request, only
    // a flood matters, and a flood keeps it awake.
    if (who === "phone" || count % 20 === 0) await this.ctx.storage.put("usage", this.usage);
    return false;
  }

  /**
   * Keeps the car's last status. False if it is no real one, if the car sent far too many today (each costs a write), or
   * if it comes too late, because the owner has just signed out all phones.
   */
  async keepStatus(key, status) {
    const day = Math.floor(Date.now() / DAY_MS);
    const kept = await this.ctx.storage.get([key, "revoked"]);
    const before = kept.get(key);
    const count = before?.day === day ? before.count + 1 : 1;
    if (kept.get("revoked") || count > MAX_STATUSES_PER_DAY || JSON.stringify(status).length > MAX_KEPT_CHARS) return false;
    await this.ctx.storage.put(key, { ...status, day, count });
    return true;
  }

  async lastContactMs() {
    if (this.ctx.getWebSockets("car").length > 0) return Date.now();
    const kept = await this.ctx.storage.get(["lastSeenMs", "lastState", "lastSealed", "revoked"]);
    return Math.max(...[
      kept.get("lastSeenMs"), kept.get("lastState")?.lastSeenMs, kept.get("lastSealed")?.atMs, kept.get("revoked")
    ].map(ms => Number(ms) || 0));
  }

  /** The only alarm of this car: for the next try of a planned climate start, or to forget the car if that is due first. */
  async setNextAlarm() {
    const now = Date.now();
    const forgetAtMs = await this.lastContactMs() + this.keepMs;
    if (forgetAtMs <= now) return this.forgetCar();
    const sched = await this.ctx.storage.get("scheduledPrecond");
    const tryAtMs = !sched ? Infinity
      : sched.triggerAtMs > now ? sched.triggerAtMs
      : Math.min(now + 30000, sched.triggerAtMs + SCHEDULE_GRACE_MS);
    await this.ctx.storage.setAlarm(Math.min(forgetAtMs, tryAtMs));
  }

  async forgetCar() {
    for (const phoneWs of this.ctx.getWebSockets("phone")) {
      try { phoneWs.close(1000, "forgotten"); } catch (_) {}
    }
    this.usage = null;
    this.wsTickets.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** What phones may know about a planned climate start: all but the grant that older cars accept as permission. */
  async scheduleInfo() {
    const kept = await this.ctx.storage.get(["scheduledPrecond", "lastScheduleResult"]);
    const { grant, ...shown } = kept.get("scheduledPrecond") || {};
    return {
      scheduledPrecond: shown.scheduleId ? shown : null,
      lastScheduleResult: kept.get("lastScheduleResult") || null
    };
  }

  consumeWsTicket(ticket) {
    if (!ticket || ticket.length < 32) return false;
    const now = Date.now();
    for (const [k, exp] of this.wsTickets.entries()) {
      if (exp <= now) this.wsTickets.delete(k);
    }
    const exp = this.wsTickets.get(ticket);
    if (!exp || exp <= now) return false;
    this.wsTickets.delete(ticket);
    return true;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Car WebSocket upgrade
    if (path.startsWith("/ws/car/")) {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return jsonResp(426, { ok: false, error: "WEBSOCKET_REQUIRED" });
      }
      const token = extractBearer(request);
      if (token.length < 32) {
        return jsonResp(401, { ok: false, error: "UNAUTHORIZED" });
      }
      const incomingHash = await sha256Hex(token);
      if (await this.ctx.storage.get("revoked")) {
        return jsonResp(410, { ok: false, error: "CAR_REVOKED" });
      }
      const storedHash = await this.ctx.storage.get("tokenHash");
      if (storedHash && !constantTimeEqualHex(storedHash, incomingHash)) {
        // First-bind tokenHash is immutable per carId; rotating credentials on BYD generates a new carId + token.
        return jsonResp(403, { ok: false, error: "TOKEN_MISMATCH" });
      }
      const adminToken = (request.headers.get("X-Car-Admin-Token") || "").trim();
      const storedAdminHash = await this.ctx.storage.get("adminHash");
      if (!storedHash) {
        await this.ctx.storage.put("tokenHash", incomingHash);
        if (adminToken.length >= 32) {
          await this.ctx.storage.put("adminHash", await sha256Hex(adminToken));
        }
      } else if (storedAdminHash) {
        if (adminToken.length < 32 || !constantTimeEqualHex(storedAdminHash, await sha256Hex(adminToken))) {
          return jsonResp(403, { ok: false, error: "ADMIN_TOKEN_MISMATCH" });
        }
      } else if (adminToken.length >= 32) {
        await this.ctx.storage.put("adminHash", await sha256Hex(adminToken));
      }
      if (await this.overLimit("car", MAX_CAR_MESSAGES_PER_DAY)) return dailyLimitResp();

      // Close any stale car sockets before accepting the new one
      for (const oldWs of this.ctx.getWebSockets("car")) {
        try { oldWs.close(1000, "replaced"); } catch (_) {}
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["car"]);
      await this.ctx.storage.put("lastSeenMs", Date.now());
      if (await this.ctx.storage.getAlarm() === null) await this.setNextAlarm();
      return new Response(null, {
        status: 101, webSocket: client, headers: { "X-Ozo-Relay-Snapshot": "1", "X-Ozo-Relay-Sealed": "1" }
      });
    }

    // 1b. Phone real-time WebSocket upgrade (/c/<carId>/ws?ticket=...)
    if (path.endsWith("/ws")) {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
        return jsonResp(426, { ok: false, error: "WEBSOCKET_REQUIRED" });
      }
      if (await this.ctx.storage.get("revoked")) return jsonResp(401, { ok: false, error: "CAR_REVOKED" });
      // Accept single-use read-only ticket from query OR Authorization Bearer header (never ?token= in URL)
      const ticket = (url.searchParams.get("ticket") || "").trim();
      let authed = this.consumeWsTicket(ticket);
      if (!authed) {
        const hdrToken = extractBearer(request);
        const storedHash = await this.ctx.storage.get("tokenHash");
        authed = hdrToken.length >= 32 && !!storedHash && constantTimeEqualHex(storedHash, await sha256Hex(hdrToken));
      }
      if (!authed) return jsonResp(401, { ok: false, error: "UNAUTHORIZED" });
      const phones = this.ctx.getWebSockets("phone");
      for (const oldWs of phones.slice(0, Math.max(0, phones.length + 1 - MAX_PHONE_SOCKETS))) {
        try { oldWs.close(1000, "too many phones"); } catch (_) {}
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["phone"]);
      const cached = await this.ctx.storage.get("lastState");
      const sealed = await this.ctx.storage.get("lastSealed");
      const carOnline = this.ctx.getWebSockets("car").length > 0;
      if (sealed) {
        try {
          server.send(JSON.stringify({ type: "sealed", last: sealed.text, online: carOnline, ...await this.scheduleInfo() }));
        } catch (_) {}
      }
      if (cached) {
        try {
          server.send(JSON.stringify({ type: "state", state: { ...cacheSnapshot(cached, cached.lastSeenMs), online: carOnline } }));
        } catch (_) {}
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. Phone API call (/c/<carId>/api/...)
    const apiMatch = path.match(/^\/c\/([a-z0-9-]{6,32})(\/api\/[a-z0-9_-]+)$/);
    if (!apiMatch) return jsonResp(404, { ok: false, error: "NOT_FOUND" });
    const carId = apiMatch[1];
    const apiPath = apiMatch[2];

    if (request.method === "POST" && apiPath === "/api/revoke") {
      const adminToken = (request.headers.get("X-Car-Admin-Token") || "").trim();
      const storedAdminHash = await this.ctx.storage.get("adminHash");
      if (await this.ctx.storage.get("revoked")) {
        return jsonResp(200, { ok: true, revoked: true });
      }
      const storedHash = await this.ctx.storage.get("tokenHash");
      if (!storedHash) {
        return jsonResp(200, { ok: true, revoked: true });
      }
      if (storedAdminHash) {
        if (adminToken.length < 32 || !constantTimeEqualHex(storedAdminHash, await sha256Hex(adminToken))) {
          return jsonResp(403, { ok: false, error: "ADMIN_UNAUTHORIZED" });
        }
      } else {
        // Legacy cars registered before adminHash existed may revoke once using their legacy Bearer token.
        const token = extractBearer(request);
        if (token.length < 32 || !constantTimeEqualHex(storedHash, await sha256Hex(token))) {
          return jsonResp(401, { ok: false, error: "UNAUTHORIZED" });
        }
      }
      await this.ctx.storage.deleteAll();
      // Kept for a while, so that signed-out phones learn why
      await this.ctx.storage.put("revoked", Date.now());
      await this.setNextAlarm();
      for (const oldWs of this.ctx.getWebSockets("car")) {
        try { oldWs.close(1000, "revoked"); } catch (_) {}
      }
      for (const phoneWs of this.ctx.getWebSockets("phone")) {
        try { phoneWs.close(1000, "revoked"); } catch (_) {}
      }
      return jsonResp(200, { ok: true, revoked: true });
    }

    const token = extractBearer(request);
    if (token.length < 32) return jsonResp(401, { ok: false, error: "UNAUTHORIZED" });

    if (await this.ctx.storage.get("revoked")) {
      return jsonResp(401, { ok: false, error: "CAR_REVOKED", message: "This car link was revoked. Scan the new QR code on your BYD." });
    }
    const storedHash = await this.ctx.storage.get("tokenHash");
    if (!storedHash) {
      return jsonResp(404, { ok: false, error: "CAR_NOT_REGISTERED", message: "The car hasn't been online for a while. It shows up here as soon as it is." });
    }
    const providedHash = await sha256Hex(token);
    if (!constantTimeEqualHex(storedHash, providedHash)) {
      return jsonResp(401, { ok: false, error: "UNAUTHORIZED" });
    }
    if (await this.overLimit("phone", MAX_PHONE_REQUESTS_PER_DAY)) return dailyLimitResp();

    const carSockets = this.ctx.getWebSockets("car");
    const carWs = carSockets.length > 0 ? carSockets[carSockets.length - 1] : null;

    const attachScheduleMeta = async (payload) =>
      payload && typeof payload === "object" ? { ...payload, ...await this.scheduleInfo() } : payload;

    // A message that only the car can open, and an answer that only the phone can open. With orLast, the phone gets the
    // last status the car left here when the car doesn't answer.
    if (request.method === "POST" && apiPath === "/api/sealed") {
      const rawBody = await request.text();
      if (rawBody.length > MAX_SEALED_REQUEST_CHARS) return jsonResp(413, { ok: false, error: "PAYLOAD_TOO_LARGE" });
      let msg;
      try { msg = JSON.parse(rawBody); } catch (_) {}
      if (typeof msg?.text !== "string") return jsonResp(400, { ok: false, error: "INVALID_JSON" });
      if (carWs) {
        try {
          const answer = await this.ask(carWs, { type: "sealed", text: msg.text }, msg.orLast ? 8000 : 12000);
          return jsonResp(200, { answer, ...(msg.orLast ? await this.scheduleInfo() : {}) });
        } catch (_) {}
      }
      if (msg.orLast) {
        const last = await this.ctx.storage.get("lastSealed");
        return jsonResp(200, { last: last?.text || null, ...await this.scheduleInfo() });
      }
      return carWs
        ? jsonResp(504, { ok: false, error: "CAR_TIMEOUT", message: "Car did not respond in time (may have lost signal or gone to sleep)." })
        : jsonResp(503, { ok: false, error: "CAR_OFFLINE", message: "Car is currently sleeping or offline." });
    }

    if (request.method === "GET" && apiPath === "/api/state") {
      if (carWs) {
        try {
          const res = await this.sendRpc(carWs, "GET", "/api/state", token, "", 8000);
          if (res.status === 200 && res.body?.carId) {
            await this.keepStatus("lastState", cacheSnapshot(res.body, Date.now()));
          }
          const bodyWithSched = res.status === 200 ? await attachScheduleMeta(res.body) : res.body;
          return jsonResp(res.status, bodyWithSched);
        } catch (_) {
          // Fall through to cached state if car just went to sleep
        }
      }
      const cached = await this.ctx.storage.get("lastState");
      if (cached) {
        return jsonResp(200, await attachScheduleMeta({ ...cacheSnapshot(cached, cached.lastSeenMs), online: false }));
      }
      const lastSeenMs = (await this.ctx.storage.get("lastSeenMs")) || 0;
      return jsonResp(200, await attachScheduleMeta({ ok: true, online: false, carId, lastSeenMs, telemetry: { gear: "UNKNOWN" } }));
    }

    if (request.method === "GET" && apiPath === "/api/receipt") {
      if (!carWs) {
        return jsonResp(503, { ok: false, error: "CAR_OFFLINE", message: "Car is offline; cannot verify receipt right now." });
      }
      const q = url.search || "";
      try {
        const res = await this.sendRpc(carWs, "GET", "/api/receipt" + q, token, "", 6000);
        return jsonResp(res.status, res.body);
      } catch (_) {
        return jsonResp(504, { ok: false, error: "CAR_TIMEOUT" });
      }
    }

    if (request.method === "POST" && apiPath === "/api/ws_ticket") {
      const now = Date.now();
      for (const [k, exp] of this.wsTickets.entries()) {
        if (exp <= now) this.wsTickets.delete(k);
      }
      while (this.wsTickets.size >= 32) {
        const oldest = this.wsTickets.keys().next().value;
        this.wsTickets.delete(oldest);
      }
      const ticket = randomHex(24);
      this.wsTickets.set(ticket, now + 60000);
      return jsonResp(200, { ok: true, ticket, expiresInSec: 60 });
    }

    if (request.method === "POST" && apiPath === "/api/schedule") {
      const rawBody = await request.text();
      if (rawBody.length > 4096) return jsonResp(413, { ok: false, error: "PAYLOAD_TOO_LARGE" });
      let cfg;
      try { cfg = JSON.parse(rawBody); } catch (_) { return jsonResp(400, { ok: false, error: "INVALID_JSON" }); }
      // Checked again right before writing: all phones may have been signed out while the request was still coming in
      const signedOut = async () => await this.ctx.storage.get("revoked") && jsonResp(401, { ok: false, error: "CAR_REVOKED" });
      if (cfg.clear) {
        await this.ctx.storage.delete("scheduledPrecond");
        await this.setNextAlarm();
        return jsonResp(200, { ok: true, message: "Scheduled pre-conditioning cleared." });
      }
      const triggerAtMs = Number(cfg.triggerAtMs);
      const preset = cfg.preset === "warm" ? "warm" : "cool";
      const now = Date.now();
      if (!Number.isFinite(triggerAtMs) || triggerAtMs < now + 30000 || triggerAtMs > now + 7 * 86400000) {
        return jsonResp(400, { ok: false, error: "INVALID_SCHEDULE_TIME", message: "Schedule must be 1 min to 7 days in the future." });
      }
      const scheduleId = crypto.randomUUID();
      if (typeof cfg.text === "string") {
        // Sealed: only the car learns what to do. The relay just delivers it on time.
        const refused = await signedOut();
        if (refused) return refused;
        await this.ctx.storage.put("scheduledPrecond", { scheduleId, triggerAtMs, text: cfg.text });
        await this.setNextAlarm();
        return jsonResp(200, { ok: true, scheduleId, triggerAtMs, message: "Scheduled." });
      }
      // Never store the raw reusable command token in DO durable storage; bind an expiring HMAC grant solely to this schedule.
      const grant = await hmacSha256Hex(token, `sched:${scheduleId}:${triggerAtMs}:${preset}`);
      const refused = await signedOut();
      if (refused) return refused;
      await this.ctx.storage.put("scheduledPrecond", { scheduleId, triggerAtMs, preset, grant });
      await this.setNextAlarm();
      return jsonResp(200, { ok: true, scheduleId, triggerAtMs, preset, message: `Scheduled ${preset} cabin pre-conditioning.` });
    }

    if (request.method === "POST" && (apiPath === "/api/command" || apiPath === "/api/settings")) {
      if (!carWs) {
        return jsonResp(503, {
          ok: false,
          error: "CAR_OFFLINE",
          message: "Car is currently sleeping or offline."
        });
      }
      const rawBody = await request.text();
      if (rawBody.length > MAX_BODY_BYTES) {
        return jsonResp(413, { ok: false, error: "PAYLOAD_TOO_LARGE" });
      }
      try {
        const res = await this.sendRpc(carWs, "POST", apiPath, token, rawBody, 12000);
        return jsonResp(res.status, res.body);
      } catch (_) {
        return jsonResp(504, {
          ok: false,
          error: "CAR_TIMEOUT",
          message: "Car did not respond in time (may have lost signal or gone to sleep)."
        });
      }
    }

    return jsonResp(405, { ok: false, error: "METHOD_NOT_ALLOWED" });
  }

  /** Sends the car a message and waits for its answer. */
  ask(carWs, message, timeoutMs) {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error("timeout"));
      }, timeoutMs);
      this.pendingRpcs.set(id, { ws: carWs, resolve, reject, timer });
      try {
        carWs.send(JSON.stringify({ ...message, id }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err);
      }
    });
  }

  sendRpc(carWs, method, path, token, body, timeoutMs) {
    const sentAtMs = Date.now();
    return this.ask(carWs, { type: "rpc", method, path, token, body, sentAtMs, expiresAtMs: sentAtMs + timeoutMs }, timeoutMs);
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    // Strictly verify sender role: phone sockets are read-only subscribers and may NEVER inject car state or RPC replies!
    const carSockets = this.ctx.getWebSockets("car");
    const activeCarWs = carSockets.length > 0 ? carSockets[carSockets.length - 1] : null;
    if (!activeCarWs || ws !== activeCarWs) {
      if (!carSockets.includes(ws)) ws.close(1008, "read only");
      return;
    }
    if (await this.overLimit("car", MAX_CAR_MESSAGES_PER_DAY)) {
      ws.close(1008, "daily limit");
      return;
    }

    let msg;
    try { msg = JSON.parse(message); } catch (_) { return; }

    if (msg.type === "sealed_state" && typeof msg.text === "string") {
      if (!await this.keepStatus("lastSealed", { text: msg.text, atMs: Date.now() })) return;
      const phones = this.ctx.getWebSockets("phone");
      if (phones.length === 0) return;
      const push = JSON.stringify({ type: "sealed", last: msg.text, online: true, ...await this.scheduleInfo() });
      for (const pws of phones) {
        try { pws.send(push); } catch (_) {}
      }
      return;
    }

    if (msg.type === "sealed_res") {
      this.settle(ws, msg.id, String(msg.text || ""));
      return;
    }

    if (msg.type === "state" && msg.state && typeof msg.state === "object") {
      const lastSeenMs = Date.now();
      if (!await this.keepStatus("lastState", cacheSnapshot(msg.state, lastSeenMs))) return;
      const phones = this.ctx.getWebSockets("phone");
      if (phones.length === 0) return;
      // Broadcast live telemetry update to all connected phone WebSockets immediately
      const pushPayload = JSON.stringify({
        type: "state",
        state: { ...msg.state, online: true, lastSeenMs, ...await this.scheduleInfo() }
      });
      for (const pws of phones) {
        try { pws.send(pushPayload); } catch (_) {}
      }
      return;
    }

    if (msg.type === "rpc_res") {
      this.settle(ws, msg.id, { status: Number(msg.status) || 200, body: msg.body || { ok: false } });
    }
  }

  settle(ws, id, answer) {
    const pending = this.pendingRpcs.get(id);
    if (!pending || pending.ws !== ws) return;
    clearTimeout(pending.timer);
    this.pendingRpcs.delete(id);
    pending.resolve(answer);
  }

  async alarm() {
    await this.runSchedule();
    await this.setNextAlarm();
  }

  /** Leaves the schedule in place as long as it should be tried again. */
  async runSchedule() {
    const sched = await this.ctx.storage.get("scheduledPrecond");
    if (!sched || Date.now() < sched.triggerAtMs - 1000) return;
    const carSockets = this.ctx.getWebSockets("car");
    const carWs = carSockets.length > 0 ? carSockets[carSockets.length - 1] : null;

    let outcome;
    let done = true;
    if (Date.now() > sched.triggerAtMs + SCHEDULE_GRACE_MS) {
      outcome = { status: "MISSED_EXPIRED" };
    } else if (!carWs) {
      outcome = { status: "WAITING_FOR_CAR" };
      done = false;
    } else {
      try {
        outcome = await this.deliverSchedule(carWs, sched);
      } catch (_) {
        outcome = { status: "RETRYING_TIMEOUT" };
        done = false;
      }
    }
    // Someone may have changed the schedule in the meantime. Then this result no longer matters.
    const latest = await this.ctx.storage.get("scheduledPrecond");
    if (latest?.scheduleId !== sched.scheduleId) return;
    const { grant, ...shown } = sched;
    await this.ctx.storage.put("lastScheduleResult", { ...shown, ...outcome, ts: Date.now() });
    if (done) await this.ctx.storage.delete("scheduledPrecond");
  }

  async deliverSchedule(carWs, sched) {
    if (sched.text) {
      const answer = await this.ask(carWs, { type: "sealed", text: sched.text, scheduled: true }, 10000);
      return { status: "DELIVERED", answer: answer.length <= MAX_KEPT_CHARS ? answer : null };
    }
    const { scheduleId, triggerAtMs, preset, grant } = sched;
    const res = await this.ask(carWs, { type: "scheduled_rpc", scheduleId, triggerAtMs, preset, grant, opId: "alarm-" + scheduleId }, 10000);
    return { status: res.status === 200 && res.body?.ok ? "EXECUTED" : ("REJECTED:" + (res.body?.error || res.status)).slice(0, 100) };
  }

  async webSocketClose(ws) {
    for (const [id, p] of this.pendingRpcs.entries()) {
      if (p.ws !== ws) continue;
      clearTimeout(p.timer);
      p.reject(new Error("closed"));
      this.pendingRpcs.delete(id);
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
