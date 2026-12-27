import { DurableObject } from "cloudflare:workers";
import { WEBUI_HTML } from "./webui.js";

const CAR_ID_RE = /^[a-z0-9-]{6,32}$/;
const MAX_BODY_BYTES = 32768;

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
      const html = WEBUI_HTML.replace('href="/manifest.json"', `href="/c/${carId}/manifest.json"`);
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        }
      });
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

export class CarRelayDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pendingRpcs = new Map();
    this.wsTickets = new Map(); // single-use 60s read-only WS tickets -> expiresAtMs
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

      // Close any stale car sockets before accepting the new one
      for (const oldWs of this.ctx.getWebSockets("car")) {
        try { oldWs.close(1000, "replaced"); } catch (_) {}
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["car"]);
      await this.ctx.storage.put("lastSeenMs", Date.now());
      return new Response(null, {
        status: 101, webSocket: client, headers: { "X-Ozo-Relay-Snapshot": "1" }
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
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["phone"]);
      const cached = await this.ctx.storage.get("lastState");
      const carOnline = this.ctx.getWebSockets("car").length > 0;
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
      await this.ctx.storage.put("revoked", true);
      await this.ctx.storage.delete(["lastState", "lastSeenMs", "tokenHash", "adminHash", "scheduledPrecond", "lastScheduleResult"]);
      await this.ctx.storage.deleteAlarm();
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
      return jsonResp(404, { ok: false, error: "CAR_NOT_REGISTERED", message: "Car has not connected to this relay yet." });
    }
    const providedHash = await sha256Hex(token);
    if (!constantTimeEqualHex(storedHash, providedHash)) {
      return jsonResp(401, { ok: false, error: "UNAUTHORIZED" });
    }

    const carSockets = this.ctx.getWebSockets("car");
    const carWs = carSockets.length > 0 ? carSockets[carSockets.length - 1] : null;

    const attachScheduleMeta = async (payload) => {
      if (!payload || typeof payload !== "object") return payload;
      const sched = await this.ctx.storage.get("scheduledPrecond");
      const lastScheduleResult = await this.ctx.storage.get("lastScheduleResult");
      const publicSched = sched && sched.scheduleId
        ? { scheduleId: sched.scheduleId, triggerAtMs: sched.triggerAtMs, preset: sched.preset || "cool" }
        : null;
      return { ...payload, scheduledPrecond: publicSched, lastScheduleResult: lastScheduleResult || null };
    };

    if (request.method === "GET" && apiPath === "/api/state") {
      if (carWs) {
        try {
          const res = await this.sendRpc(carWs, "GET", "/api/state", token, "", 8000);
          if (res.status === 200 && res.body?.carId) {
            await this.ctx.storage.put("lastState", cacheSnapshot(res.body, Date.now()));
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
      if (rawBody.length > 2048) return jsonResp(413, { ok: false, error: "PAYLOAD_TOO_LARGE" });
      let cfg;
      try { cfg = JSON.parse(rawBody); } catch (_) { return jsonResp(400, { ok: false, error: "INVALID_JSON" }); }
      if (cfg.clear) {
        await this.ctx.storage.delete("scheduledPrecond");
        await this.ctx.storage.deleteAlarm();
        return jsonResp(200, { ok: true, message: "Scheduled pre-conditioning cleared." });
      }
      const triggerAtMs = Number(cfg.triggerAtMs);
      const preset = cfg.preset === "warm" ? "warm" : "cool";
      const now = Date.now();
      if (!Number.isFinite(triggerAtMs) || triggerAtMs < now + 30000 || triggerAtMs > now + 7 * 86400000) {
        return jsonResp(400, { ok: false, error: "INVALID_SCHEDULE_TIME", message: "Schedule must be 1 min to 7 days in the future." });
      }
      const scheduleId = crypto.randomUUID();
      // Never store the raw reusable command token in DO durable storage; bind an expiring HMAC grant solely to this schedule.
      const grant = await hmacSha256Hex(token, `sched:${scheduleId}:${triggerAtMs}:${preset}`);
      await this.ctx.storage.put("scheduledPrecond", { scheduleId, triggerAtMs, preset, grant });
      await this.ctx.storage.setAlarm(triggerAtMs);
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

  sendRpc(carWs, method, path, token, body, timeoutMs) {
    const id = crypto.randomUUID();
    const sentAtMs = Date.now();
    const expiresAtMs = sentAtMs + timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error("timeout"));
      }, timeoutMs);
      this.pendingRpcs.set(id, { ws: carWs, resolve, reject, timer });
      try {
        carWs.send(JSON.stringify({ type: "rpc", id, method, path, token, body, sentAtMs, expiresAtMs }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err);
      }
    });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    // Strictly verify sender role: phone sockets are read-only subscribers and may NEVER inject car state or RPC replies!
    const carSockets = this.ctx.getWebSockets("car");
    const activeCarWs = carSockets.length > 0 ? carSockets[carSockets.length - 1] : null;
    if (!activeCarWs || ws !== activeCarWs) {
      return;
    }

    let msg;
    try { msg = JSON.parse(message); } catch (_) { return; }

    if (msg.type === "state" && msg.state && typeof msg.state === "object") {
      const lastSeenMs = Date.now();
      await this.ctx.storage.put("lastState", cacheSnapshot(msg.state, lastSeenMs));
      const phones = this.ctx.getWebSockets("phone");
      if (phones.length === 0) return;
      const sched = await this.ctx.storage.get("scheduledPrecond");
      const lastScheduleResult = await this.ctx.storage.get("lastScheduleResult");
      const publicSched = sched && sched.scheduleId
        ? { scheduleId: sched.scheduleId, triggerAtMs: sched.triggerAtMs, preset: sched.preset || "cool" }
        : null;
      // Broadcast live telemetry update to all connected phone WebSockets immediately
      const pushPayload = JSON.stringify({
        type: "state",
        state: { ...msg.state, online: true, lastSeenMs, scheduledPrecond: publicSched, lastScheduleResult: lastScheduleResult || null }
      });
      for (const pws of phones) {
        try { pws.send(pushPayload); } catch (_) {}
      }
      return;
    }

    if (msg.type === "rpc_res" && msg.id) {
      const pending = this.pendingRpcs.get(msg.id);
      if (pending && pending.ws === ws) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(msg.id);
        pending.resolve({ status: Number(msg.status) || 200, body: msg.body || { ok: false } });
      }
    }
  }

  sendScheduledRpc(carWs, sched, opId, timeoutMs) {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error("timeout"));
      }, timeoutMs);
      this.pendingRpcs.set(id, { ws: carWs, resolve, reject, timer });
      try {
        carWs.send(JSON.stringify({
          type: "scheduled_rpc",
          id,
          scheduleId: sched.scheduleId,
          triggerAtMs: sched.triggerAtMs,
          preset: sched.preset || "cool",
          grant: sched.grant,
          opId
        }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err);
      }
    });
  }

  async alarm() {
    const sched = await this.ctx.storage.get("scheduledPrecond");
    if (!sched || !sched.scheduleId) return;
    const now = Date.now();
    if (now < sched.triggerAtMs - 1000) {
      await this.ctx.storage.setAlarm(sched.triggerAtMs);
      return;
    }
    const graceDeadline = sched.triggerAtMs + 5 * 60 * 1000;
    if (now > graceDeadline) {
      await this.ctx.storage.delete("scheduledPrecond");
      await this.ctx.storage.put("lastScheduleResult", { scheduleId: sched.scheduleId, triggerAtMs: sched.triggerAtMs, preset: sched.preset, status: "MISSED_EXPIRED", ts: now });
      return;
    }
    const opId = "alarm-" + sched.scheduleId;
    const carSockets = this.ctx.getWebSockets("car");
    const carWs = carSockets.length > 0 ? carSockets[carSockets.length - 1] : null;

    if (!carWs || !sched.grant) {
      const latest = await this.ctx.storage.get("scheduledPrecond");
      if (!latest || latest.scheduleId !== sched.scheduleId) return;
      if (now < graceDeadline) {
        await this.ctx.storage.setAlarm(Math.min(graceDeadline, now + 30000));
        await this.ctx.storage.put("lastScheduleResult", { scheduleId: sched.scheduleId, triggerAtMs: sched.triggerAtMs, preset: sched.preset, status: "WAITING_FOR_CAR", ts: now });
      } else {
        await this.ctx.storage.delete("scheduledPrecond");
        await this.ctx.storage.put("lastScheduleResult", { scheduleId: sched.scheduleId, triggerAtMs: sched.triggerAtMs, preset: sched.preset, status: "MISSED_CAR_OFFLINE", ts: now });
      }
      return;
    }
    try {
      const res = await this.sendScheduledRpc(carWs, sched, opId, 10000);
      const ok = res.status === 200 && res.body && res.body.ok;
      // Atomic schedule-ID check before deleting so an older alarm never wipes a newer replacement schedule
      const latest = await this.ctx.storage.get("scheduledPrecond");
      if (latest && latest.scheduleId === sched.scheduleId) {
        await this.ctx.storage.delete("scheduledPrecond");
      }
      await this.ctx.storage.put("lastScheduleResult", {
        scheduleId: sched.scheduleId,
        triggerAtMs: sched.triggerAtMs,
        preset: sched.preset,
        status: ok ? "EXECUTED" : ("REJECTED:" + (res.body?.error || res.status)),
        ts: Date.now()
      });
    } catch (_) {
      const latest = await this.ctx.storage.get("scheduledPrecond");
      if (!latest || latest.scheduleId !== sched.scheduleId) return;
      const retryNow = Date.now();
      if (retryNow < graceDeadline) {
        await this.ctx.storage.setAlarm(Math.min(graceDeadline, retryNow + 30000));
        await this.ctx.storage.put("lastScheduleResult", { scheduleId: sched.scheduleId, triggerAtMs: sched.triggerAtMs, preset: sched.preset, status: "RETRYING_TIMEOUT", ts: retryNow });
      } else {
        await this.ctx.storage.delete("scheduledPrecond");
        await this.ctx.storage.put("lastScheduleResult", { scheduleId: sched.scheduleId, triggerAtMs: sched.triggerAtMs, preset: sched.preset, status: "FAILED_TIMEOUT", ts: retryNow });
      }
    }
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
