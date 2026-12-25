/**
 * HIDDEN WORD — Ultra-Lightweight Zero-Dependency Real-Time Server (Synology Docker Ready)
 * Runtime: Node.js 20+ / 22+ (uses built-in http, fs, path, fetch only — 0 npm packages!)
 * Storage: 100% In-Memory RAM (0 disk writes, safe for :ro volume mount on Synology NAS)
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = __dirname;

const MAX_ROOMS = 500;
const MAX_MSGS_PER_ROOM = 200;
const ROOM_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours idle auto-cleanup
const MAX_BODY_BYTES = 256 * 1024;      // 256 KB safety limit
const SSE_PING_MS = 15000;              // 15s keepalive for Synology Nginx / mobile NAT

const startedAt = Date.now();
// roomKey -> { messages: Array<{ ...packet, _srvTs: number }>, clients: Set<http.ServerResponse>, lastActivity: number }
const rooms = new Map();

function safeDecode(raw) {
  try {
    return decodeURIComponent(raw);
  } catch (e) {
    return '';
  }
}

function sanitizeRoomKey(raw) {
  const clean = String(raw || '').trim().slice(0, 120);
  if (!clean || !/^[a-zA-Z0-9._:-]+$/.test(clean)) return '';
  return clean;
}

function resolveSinceTs(searchParams, defaultWindowMs = 180000) {
  const sinceSec = Number(searchParams.get('sinceSec') || 0);
  if (Number.isFinite(sinceSec) && sinceSec > 0) {
    return Date.now() - Math.min(sinceSec, 3600) * 1000;
  }
  const sinceParam = Number(searchParams.get('since') || 0);
  if (Number.isFinite(sinceParam) && sinceParam > 0) {
    return sinceParam;
  }
  return defaultWindowMs > 0 ? (Date.now() - defaultWindowMs) : 0;
}

function getOrCreateRoom(key) {
  let room = rooms.get(key);
  if (!room) {
    // Evict oldest idle room if cap reached
    if (rooms.size >= MAX_ROOMS) {
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [k, r] of rooms.entries()) {
        if (r.clients.size === 0 && r.lastActivity < oldestTs) {
          oldestTs = r.lastActivity;
          oldestKey = k;
        }
      }
      if (oldestKey) rooms.delete(oldestKey);
    }
    room = { messages: [], clients: new Set(), lastActivity: Date.now() };
    rooms.set(key, room);
  }
  room.lastActivity = Date.now();
  return room;
}

function countActiveClients() {
  let total = 0;
  for (const r of rooms.values()) total += r.clients.size;
  return total;
}

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStaticFile(res, filePath, contentType, cacheControl, isHead = false) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(isHead ? undefined : 'Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'Content-Length': data.length
    });
    if (isHead) res.end();
    else res.end(data);
  });
}

function broadcastSse(room, packet) {
  if (!room.clients.size) return;
  const line = `data: ${JSON.stringify(packet)}\n\n`;
  for (const clientRes of room.clients) {
    if (clientRes.writableEnded || clientRes.destroyed) {
      room.clients.delete(clientRes);
      continue;
    }
    try {
      clientRes.write(line);
    } catch (e) {
      room.clients.delete(clientRes);
    }
  }
}

// Periodic keepalive ping + stale room garbage collection
const heartbeatTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, room] of rooms.entries()) {
    for (const clientRes of room.clients) {
      if (clientRes.writableEnded || clientRes.destroyed) {
        room.clients.delete(clientRes);
        continue;
      }
      try {
        clientRes.write(': ping\n\n');
      } catch (e) {
        room.clients.delete(clientRes);
      }
    }
    if (room.clients.size === 0 && now - room.lastActivity > ROOM_TTL_MS) {
      rooms.delete(key);
    }
  }
}, SSE_PING_MS);
heartbeatTimer.unref();

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // 1. Health & Server Discovery Ping
    if (pathname === '/api/ping' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        mode: 'synology-sse',
        sse: true,
        rooms: rooms.size,
        clients: countActiveClients(),
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
      });
    }

    // 2. Real-Time SSE Room Stream: GET /api/stream/:roomKey?sinceSec=180
    if (pathname.startsWith('/api/stream/') && req.method === 'GET') {
      const rawKey = safeDecode(pathname.slice('/api/stream/'.length));
      const roomKey = sanitizeRoomKey(rawKey);
      if (!roomKey) return sendJson(res, 400, { ok: false, error: 'INVALID_ROOM' });

      const sinceTs = resolveSinceTs(parsedUrl.searchParams, 180000);
      const room = getOrCreateRoom(roomKey);

      if (req.socket) {
        if (typeof req.socket.setTimeout === 'function') req.socket.setTimeout(0);
        if (typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
        if (typeof req.socket.setKeepAlive === 'function') req.socket.setKeepAlive(true, 15000);
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no' // Critical: tells Synology Nginx Reverse Proxy to flush immediately!
      });
      res.write('retry: 1500\n');
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, room: roomKey, ts: Date.now() })}\n\n`);

      // Replay recent packets so mobile reconnects never miss messages
      for (const msg of room.messages) {
        const msgTs = Number(msg._srvTs || msg.ts || 0);
        if (msgTs >= sinceTs) {
          res.write(`data: ${JSON.stringify(msg)}\n\n`);
        }
      }

      room.clients.add(res);
      const onDisconnect = () => {
        room.clients.delete(res);
        room.lastActivity = Date.now();
      };
      // IMPORTANT (Node 16+/22): listen on `res`, NOT `req` — `req` emits 'close' immediately on GET!
      res.on('close', onDisconnect);
      res.on('error', onDisconnect);
      return;
    }

    // 3. Room Publish & Polling Fallback: GET/POST /api/room/:roomKey
    if (pathname.startsWith('/api/room/')) {
      const rawKey = safeDecode(pathname.slice('/api/room/'.length));
      const roomKey = sanitizeRoomKey(rawKey);
      if (!roomKey) return sendJson(res, 400, { ok: false, error: 'INVALID_ROOM' });

      if (req.method === 'GET') {
        const sinceTs = resolveSinceTs(parsedUrl.searchParams, 0);
        const room = rooms.get(roomKey);
        if (!room) return sendJson(res, 200, []);
        room.lastActivity = Date.now();
        const list = sinceTs > 0
          ? room.messages.filter(m => Number(m._srvTs || m.ts || 0) >= sinceTs)
          : room.messages;
        return sendJson(res, 200, list);
      }

      if (req.method === 'POST') {
        const rawBody = await readBody(req);
        let packet;
        try {
          packet = JSON.parse(rawBody);
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: 'INVALID_JSON' });
        }
        if (!packet || typeof packet !== 'object') {
          return sendJson(res, 400, { ok: false, error: 'INVALID_PACKET' });
        }
        const room = getOrCreateRoom(roomKey);
        const enriched = { ...packet, _srvTs: Date.now() };

        // Dedup by msgId inside room buffer
        if (!enriched.msgId || !room.messages.some(m => m.msgId === enriched.msgId)) {
          room.messages.push(enriched);
          if (room.messages.length > MAX_MSGS_PER_ROOM) {
            room.messages.splice(0, room.messages.length - MAX_MSGS_PER_ROOM);
          }
        }
        broadcastSse(room, enriched);
        return sendJson(res, 200, { ok: true, subscribers: room.clients.size });
      }
    }

    // 4. Optional Strict-Allowlist Gemini Proxy: POST /api/gemini
    if (pathname === '/api/gemini' && req.method === 'POST') {
      const rawBody = await readBody(req, 512 * 1024);
      let reqData;
      try { reqData = JSON.parse(rawBody); } catch (e) { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
      const targetUrlStr = String(reqData && reqData.url || '');
      let targetUrl;
      try { targetUrl = new URL(targetUrlStr); } catch (e) { return sendJson(res, 400, { error: 'INVALID_URL' }); }
      const allowedHosts = new Set(['generativelanguage.googleapis.com', 'aiplatform.googleapis.com']);
      if (targetUrl.protocol !== 'https:' || !allowedHosts.has(targetUrl.hostname)) {
        return sendJson(res, 403, { error: 'HOST_NOT_ALLOWED' });
      }
      const fwdHeaders = { 'Content-Type': 'application/json' };
      if (reqData.headers && typeof reqData.headers['x-goog-api-key'] === 'string') {
        fwdHeaders['x-goog-api-key'] = reqData.headers['x-goog-api-key'];
      }
      const upstream = await fetch(targetUrl.toString(), {
        method: 'POST',
        headers: fwdHeaders,
        body: JSON.stringify(reqData.payload || {})
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(text);
      return;
    }

    // 5. Static Web App Files
    if (req.method === 'GET' || req.method === 'HEAD') {
      const isHead = req.method === 'HEAD';
      if (pathname === '/' || pathname === '/index.html') {
        return serveStaticFile(
          res,
          path.join(ROOT_DIR, 'index.html'),
          'text/html; charset=utf-8',
          'no-cache, no-store, must-revalidate',
          isHead
        );
      }
      if (pathname === '/apple-touch-icon.png' || pathname === '/favicon.ico') {
        return serveStaticFile(
          res,
          path.join(ROOT_DIR, 'apple-touch-icon.png'),
          'image/png',
          'public, max-age=86400',
          isHead
        );
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    if (res.headersSent) {
      if (!res.writableEnded) {
        try { res.end(); } catch (e) {}
      }
      return;
    }
    if (err && err.message === 'PAYLOAD_TOO_LARGE') {
      return sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
    }
    sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR' });
  }
});

// Disable default Node timeouts that might cut long-lived SSE connections
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 0;

server.listen(PORT, HOST, () => {
  console.log(`[HIDDEN WORD] Real-Time SSE Server listening on http://${HOST}:${PORT}`);
});

function shutdown(sig) {
  console.log(`[HIDDEN WORD] Received ${sig}, shutting down cleanly...`);
  for (const room of rooms.values()) {
    for (const c of room.clients) { try { c.end(); } catch (e) {} }
    room.clients.clear();
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
