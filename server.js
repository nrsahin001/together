'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// Local development: read variables from a .env file next to this script (real environment variables win, e.g. on Render).
if (typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(path.join(__dirname, '.env')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}
const { loadConfig, createAuth, LoginError } = require('./auth');
const { createDb } = require('./db');

const PORT = process.env.PORT || 5000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

const cfg = loadConfig();
const auth = createAuth(cfg);
const db = createDb(process.env);

// ---- login page ----
const MESSAGES = {
  access_denied: 'You chose not to share your account with Together.',
  expired: 'Your sign-in took too long or was started in another browser. Please try again.',
  unavailable: "The sign-in service isn't reachable right now. Please try again in a minute.",
  login_failed: "We couldn't sign you in. Please try again.",
};
const loginTemplate = fs.readFileSync(path.join(__dirname, 'views', 'login.html'), 'utf8');
function safeNext(next) {
  const s = String(next || '');
  return /^\/(?!\/)[^\r\n]*$/.test(s) ? s : '/';
}
function renderLogin(errorCode, nextParam = '/') {
  const msg = MESSAGES[errorCode] || '';
  const safe = safeNext(nextParam);
  const startHref = safe !== '/' ? `/auth/start?next=${encodeURIComponent(safe)}` : '/auth/start';
  const signup = cfg.signupUrl ? `<p class="small">No account yet? <a href="${cfg.signupUrl}" rel="noopener">Create one</a></p>` : '';
  return loginTemplate
    .replace('{{ERROR}}', msg ? `<p class="error" role="alert">${msg}</p>` : '')
    .replace('{{SIGNUP}}', signup)
    .replace('/auth/start', startHref)
    .replace(/\{\{PROVIDER\}\}/g, cfg.provider.replace(/[<>&"']/g, ''));
}

// ---- rate limiter ----
const hits = new Map();
function limited(req, key, max, windowMs = 60000) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ip = (cfg.trustProxy && xff.length ? xff[xff.length - 1] : req.socket.remoteAddress) || 'unknown';
  const k = `${key}|${ip}`, now = Date.now();
  const h = (hits.get(k) || []).filter((t) => now - t < windowMs);
  h.push(now); hits.set(k, h);
  return h.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 60000)) hits.delete(k); }, 60000).unref();

// ---- HTTP ----
function redirect(res, location, status = 302) { res.writeHead(status, { Location: location }); res.end(); }
function text(res, status, body, type = 'text/plain; charset=utf-8') { res.writeHead(status, { 'Content-Type': type }); res.end(body); }

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return text(res, 400, 'Bad request'); }
  if (rel.includes('\0')) return text(res, 400, 'Bad request');
  const file = path.resolve(PUBLIC_DIR, '.' + (rel === '/' ? '/index.html' : rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return text(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return text(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

async function handleCallback(req, res, url) {
  const clear = auth.clearCookies()[1];
  try {
    const { claims, next } = await auth.finishLogin(Object.fromEntries(url.searchParams), auth.pendingFrom(req));
    res.setHeader('Set-Cookie', [clear, auth.sessionCookie(claims)]);
    redirect(res, next || '/');
  } catch (err) {
    const code = err instanceof LoginError ? err.code : 'unavailable';
    console.warn('login failed:', code, '-', err.detail || err.message);
    res.setHeader('Set-Cookie', clear);
    redirect(res, `/login?error=${code}`);
  }
}

const lastFeedback = new Map();
async function handleFeedback(req, res) {
  const session = auth.getSession(req);
  if (!session) return text(res, 401, 'Please sign in again.');
  if (!String(req.headers['content-type']).startsWith('application/json')) return text(res, 415, 'Bad request');
  const user = session.user || session;
  if (Date.now() - (lastFeedback.get(user.sub) || 0) < 60000) return text(res, 429, 'Please wait a minute before sending again.');
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20000) return text(res, 413, 'Message is too long.');
  }
  let body;
  try { body = JSON.parse(raw); } catch { return text(res, 400, 'Bad request'); }
  const rating = Math.min(5, Math.max(1, Math.floor(Number(body.rating)) || 3));
  if (!db.enabled) return text(res, 503, 'Feedback storage is not set up.');
  await db.saveFeedback(String(user.name || 'User').slice(0, 80), rating, String(body.message || '').slice(0, 5000));
  lastFeedback.set(user.sub, Date.now());
  return text(res, 200, 'Sent');
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
  if (cfg.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

  if (p === '/healthz') return text(res, 200, 'ok');

  if (req.method === 'GET' && p === '/auth/start') {
    if (limited(req, 'auth', 20)) return text(res, 429, 'Too many attempts. Please wait a minute.');
    try {
      const { url: authUrl, pendingCookie } = await auth.startLogin(url.searchParams.get('next'));
      res.setHeader('Set-Cookie', pendingCookie);
      return redirect(res, authUrl);
    } catch (err) {
      console.error('could not start login:', err.message);
      return redirect(res, '/login?error=unavailable');
    }
  }
  if (req.method === 'GET' && (p === '/auth/callback' || (p === '/' && (url.searchParams.has('code') || url.searchParams.has('error'))))) {
    if (limited(req, 'auth', 20)) return text(res, 429, 'Too many attempts. Please wait a minute.');
    return handleCallback(req, res, url);
  }

  const session = auth.getSession(req);

  if (p === '/login') {
    const nextUrl = safeNext(url.searchParams.get('next'));
    if (session) return redirect(res, nextUrl);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(renderLogin(url.searchParams.get('error'), nextUrl));
  }
  if (p === '/logout' && req.method === 'POST') {
    if (session) {
      await removeUserFromAllRooms(session.sub).catch(() => {});
    }
    res.setHeader('Set-Cookie', auth.clearCookies());
    return redirect(res, '/login', 303);
  }
  if (p === '/api/feedback' && req.method === 'POST') return handleFeedback(req, res);

  if (p === '/api/me') {
    if (!session) return text(res, 401, JSON.stringify({ error: 'not signed in' }), 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    let activeRoom = null;
    if (db.enabled) {
      const saved = await db.getActiveSession(session.sub).catch(() => null);
      if (saved && rooms.has(saved.room_code)) {
        activeRoom = saved.room_code;
      }
    } else {
      for (const [code, room] of rooms) {
        if (room.approvedSubs.has(session.sub)) { activeRoom = code; break; }
      }
    }
    return text(
      res,
      200,
      JSON.stringify({ sub: session.sub, name: session.name, picture: session.picture, activeRoom }),
      'application/json'
    );
  }

  if (!session) {
    if (req.method === 'GET' && (p === '/' || p.endsWith('.html'))) {
      const nextParam = url.search ? `?next=${encodeURIComponent(p + url.search)}` : '';
      return redirect(res, `/login${nextParam}`);
    }
    return text(res, 401, 'Sign in required');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return text(res, 405, 'Method not allowed');
  return serveStatic(req, res, p);
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) text(res, 500, 'Server error'); else res.end();
  });
});

// ---- WebSocket signaling + PostgreSQL-backed persistent room sessions ----
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
wss.on('error', (err) => console.error('websocket server error:', err.message));

const rooms = new Map();
function logLeave(member) {
  const entry = member?.log;
  if (!entry) return;
  member.log = null;
  entry.then((id) => id && db.logLeave(id)).catch(() => {});
}
// Heartbeat: if the server crashes, last_seen still shows when each person was last present
setInterval(async () => {
  const ids = (await Promise.all([...rooms.values()].flatMap((r) => [...r.members.values()].map((m) => m.log)))).filter(Boolean);
  if (ids.length) await db.logSeen(ids).catch(() => {});
}, 60000).unref();
const WEEK = 7 * 24 * 60 * 60 * 1000;
const PERMS = ['control', 'stream', 'screen', 'mic', 'cam'];
function cleanSettings(s) {
  const max = Math.max(0, Math.floor(Number(s?.max)) || 0); // 0 = unlimited
  return { max: max === 1 ? 2 : max, users: { ...s?.users }, ...Object.fromEntries(PERMS.map((k) => [k, s?.[k] !== false])) };
}
const expired = (room) => Date.now() - room.createdAt > WEEK;
async function closeRoom(room) {
  room.members.forEach(logLeave);
  const reason = 'This room expired after 1 week.';
  for (const w of room.pending.values()) { w.pendingRoomCode = null; send(w, { type: 'join-rejected', reason }); }
  for (const m of room.members.values()) { m.roomCode = null; send(m, { type: 'kicked', reason }); }
  rooms.delete(room.code);
  await db.deleteRoom(room.code).catch(() => {});
}
setInterval(() => { for (const r of rooms.values()) if (expired(r)) closeRoom(r); }, 60000).unref();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = Array.from({ length: 6 }, () => chars[crypto.randomInt(0, chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

server.on('upgrade', (req, socket, head) => {
  const reject = (line) => { socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  if (limited(req, 'ws', 40)) return reject('429 Too Many Requests');
  const session = auth.getSession(req);
  if (!session) return reject('401 Unauthorized');
  try { if (new URL(req.headers.origin || '').host !== req.headers.host) return reject('403 Forbidden'); }
  catch { return reject('403 Forbidden'); }
  wss.handleUpgrade(req, socket, head, (ws) => { ws.user = session; wss.emit('connection', ws, req); });
});

function send(ws, obj) { if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); }

function peerInfo(ws, room) {
  return {
    id: ws.clientId,
    sub: ws.user.sub,
    name: ws.user.name,
    picture: ws.user.picture || null,
    isAdmin: room ? room.adminSub === ws.user.sub : false,
    perms: room ? Object.fromEntries(PERMS.map((k) => [k, room.settings.users[ws.user.sub]?.[k] ?? room.settings[k]])) : {},
  };
}

function broadcastRoom(room, excludeWs, obj) {
  for (const peer of room.members.values()) {
    if (peer !== excludeWs) send(peer, obj);
  }
}

function syncRoomRoster(room) {
  const membersList = Array.from(room.members.values()).map((m) => peerInfo(m, room));
  const pendingList = Array.from(room.pending.values()).map((p) => peerInfo(p, room));
  for (const member of room.members.values()) {
    const memberIsAdmin = member.user.sub === room.adminSub;
    send(member, {
      type: 'room-state',
      room: room.code,
      adminSub: room.adminSub,
      isAdmin: memberIsAdmin,
      settings: room.settings,
      members: membersList,
      pending: memberIsAdmin ? pendingList : [],
    });
  }
}

function scheduleEmptyRoomCheck(room) {
  if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
  if (room.members.size > 0) return;

  room.cleanupTimer = setTimeout(async () => {
    if (room.members.size === 0 && room.approvedSubs.size === 0) {
      for (const waiter of room.pending.values()) {
        waiter.pendingRoomCode = null;
        send(waiter, { type: 'join-rejected', reason: 'The room was closed.' });
      }
      rooms.delete(room.code);
      await db.deleteRoom(room.code).catch(() => {});
    }
  }, 2 * 60 * 60 * 1000);
  room.cleanupTimer.unref();
}

function disconnectSocket(ws) {
  if (ws.pendingRoomCode) {
    const pRoom = rooms.get(ws.pendingRoomCode);
    if (pRoom && pRoom.pending.has(ws.clientId)) {
      pRoom.pending.delete(ws.clientId);
      syncRoomRoster(pRoom);
    }
    ws.pendingRoomCode = null;
  }

  const code = ws.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  ws.roomCode = null;
  if (!room) return;

  logLeave(room.members.get(ws.clientId));
  room.members.delete(ws.clientId);
  broadcastRoom(room, ws, { type: 'peer-left', peerId: ws.clientId, sub: ws.user.sub, name: ws.user.name });
  syncRoomRoster(room);

  if (room.members.size === 0) {
    scheduleEmptyRoomCheck(room);
  }
}

async function leaveRoomExplicitly(ws) {
  if (ws.pendingRoomCode) {
    const pRoom = rooms.get(ws.pendingRoomCode);
    if (pRoom && pRoom.pending.has(ws.clientId)) {
      pRoom.pending.delete(ws.clientId);
      syncRoomRoster(pRoom);
    }
    ws.pendingRoomCode = null;
  }

  const code = ws.roomCode;
  ws.roomCode = null;
  const sub = ws.user.sub;

  await db.removeParticipant(sub).catch(() => {});
  if (!code) return;

  const room = rooms.get(code);
  if (!room) return;

  logLeave(room.members.get(ws.clientId));
  room.members.delete(ws.clientId);
  room.approvedSubs.delete(sub);

  if (room.members.size === 0 && room.approvedSubs.size === 0) {
    for (const waiter of room.pending.values()) {
      waiter.pendingRoomCode = null;
      send(waiter, { type: 'join-rejected', reason: 'The room was closed by the host.' });
    }
    rooms.delete(code);
    await db.deleteRoom(code).catch(() => {});
    return;
  }

  if (room.adminSub === sub) {
    const nextConnected = room.members.values().next().value;
    const nextSub = nextConnected ? nextConnected.user.sub : room.approvedSubs.values().next().value;
    if (nextSub) {
      room.adminSub = nextSub;
      await db.upsertRoom(room.code, nextSub).catch(() => {});
      if (nextConnected) {
        await db.saveParticipant({
          userSub: nextSub,
          roomCode: room.code,
          userName: nextConnected.user.name,
          userPicture: nextConnected.user.picture,
          isAdmin: true,
        }).catch(() => {});
      }
    }
  }

  broadcastRoom(room, ws, { type: 'peer-left', peerId: ws.clientId, sub, name: ws.user.name });
  syncRoomRoster(room);
  if (room.members.size === 0) scheduleEmptyRoomCheck(room);
}

async function removeUserFromAllRooms(sub) {
  await db.removeParticipant(sub).catch(() => {});
  for (const [code, room] of rooms) {
    room.approvedSubs.delete(sub);
    for (const [cid, memberWs] of room.members) {
      if (memberWs.user.sub === sub) {
        memberWs.roomCode = null;
        logLeave(room.members.get(cid));
        room.members.delete(cid);
        broadcastRoom(room, memberWs, { type: 'peer-left', peerId: cid, sub, name: memberWs.user.name });
      }
    }
    if (room.members.size === 0 && room.approvedSubs.size === 0) {
      rooms.delete(code);
      await db.deleteRoom(code).catch(() => {});
    } else {
      syncRoomRoster(room);
    }
  }
}

async function admitMember(room, targetWs, isRejoin = false) {
  room.pending.delete(targetWs.clientId);
  targetWs.pendingRoomCode = null;
  if (room.cleanupTimer) { clearTimeout(room.cleanupTimer); room.cleanupTimer = null; }

  for (const [existingId, existingWs] of [...room.members.entries()]) {
    if (existingWs !== targetWs && existingWs.user.sub === targetWs.user.sub) {
      existingWs.roomCode = null;
      logLeave(room.members.get(existingId));
      room.members.delete(existingId);
      broadcastRoom(room, existingWs, { type: 'peer-left', peerId: existingId, sub: existingWs.user.sub, name: existingWs.user.name });
      try { existingWs.close(); } catch {}
    }
  }

  if (expired(room)) { await closeRoom(room); return send(targetWs, { type: 'join-rejected', reason: 'This room expired after 1 week.' }); }

  if (room.settings.max && room.members.size >= room.settings.max && room.adminSub !== targetWs.user.sub) {
    send(targetWs, { type: 'join-rejected', reason: 'This room has reached its maximum capacity.' });
    syncRoomRoster(room);
    return;
  }

  const existingPeers = Array.from(room.members.values()).map((m) => peerInfo(m, room));
  room.members.set(targetWs.clientId, targetWs);
  targetWs.log = db.logJoin(room.code, String(targetWs.user.name || 'User').slice(0, 80), room.members.size).catch(() => null);
  room.approvedSubs.add(targetWs.user.sub);
  targetWs.roomCode = room.code;

  const memberIsAdmin = room.adminSub === targetWs.user.sub;
  await db.upsertRoom(room.code, room.adminSub).catch(() => {});
  await db.saveParticipant({
    userSub: targetWs.user.sub,
    roomCode: room.code,
    userName: targetWs.user.name,
    userPicture: targetWs.user.picture,
    isAdmin: memberIsAdmin,
  }).catch((err) => console.error('Failed to persist participant:', err.message));

  send(targetWs, {
    type: 'joined',
    room: room.code,
    selfId: targetWs.clientId,
    selfSub: targetWs.user.sub,
    adminSub: room.adminSub,
    isAdmin: memberIsAdmin,
    rejoined: isRejoin,
    peers: existingPeers,
    you: peerInfo(targetWs, room),
  });

  broadcastRoom(room, targetWs, {
    type: 'peer-joined',
    peer: peerInfo(targetWs, room),
  });

  syncRoomRoster(room);
}

wss.on('connection', (ws) => {
  ws.clientId = crypto.randomUUID();
  ws.roomCode = null;
  ws.pendingRoomCode = null;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', (err) => console.warn('websocket error:', err.code || err.message));

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'resume-session') {
      const sub = ws.user.sub;
      let targetCode = null;

      if (db.enabled) {
        const saved = await db.getActiveSession(sub).catch(() => null);
        if (saved) targetCode = saved.room_code;
      } else {
        for (const [code, r] of rooms) {
          if (r.approvedSubs.has(sub)) { targetCode = code; break; }
        }
      }

      if (!targetCode) {
        return send(ws, { type: 'no-active-session' });
      }

      let room = rooms.get(targetCode);
      if (!room && db.enabled) {
        const all = await db.loadAllRooms().catch(() => []);
        const found = all.find((x) => x.code === targetCode);
        if (found) {
          room = {
            code: found.code,
            adminSub: found.adminSub,
            settings: cleanSettings(found.settings),
            createdAt: found.createdAt,
            approvedSubs: new Set(found.participants.map((p) => p.user_sub)),
            members: new Map(),
            pending: new Map(),
            cleanupTimer: null,
          };
          rooms.set(found.code, room);
        }
      }

      if (!room || !room.approvedSubs.has(sub)) {
        await db.removeParticipant(sub).catch(() => {});
        return send(ws, { type: 'no-active-session' });
      }

      await admitMember(room, ws, true);
      return;
    }

    if (msg.type === 'create-room') {
      await leaveRoomExplicitly(ws);
      let code = String(msg.room || '').trim().toUpperCase();
      if (code) {
        if (!/^[A-Z0-9]{4,12}$/.test(code)) {
          return send(ws, { type: 'error', message: 'Room code must be 4-12 letters or digits.' });
        }
        if (rooms.has(code)) {
          return send(ws, { type: 'error', message: 'That room code is already active. Try another or leave blank.' });
        }
      } else {
        code = generateRoomCode();
      }

      const room = {
        code,
        adminSub: ws.user.sub,
        settings: cleanSettings(msg.settings),
        createdAt: Date.now(),
        approvedSubs: new Set([ws.user.sub]),
        members: new Map(),
        pending: new Map(),
        cleanupTimer: null,
      };
      rooms.set(code, room);
      await admitMember(room, ws, false);
      await db.saveSettings(code, room.settings).catch(() => {});
      return;
    }

    if (msg.type === 'request-join') {
      const code = String(msg.room || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{4,12}$/.test(code)) {
        return send(ws, { type: 'error', message: 'Enter a valid 4-12 character room code.' });
      }
      const room = rooms.get(code);
      if (!room) {
        return send(ws, { type: 'error', message: `Room "${code}" was not found. Ask the host to create it first.` });
      }
      if (room.settings.max && room.members.size >= room.settings.max && room.adminSub !== ws.user.sub) {
        return send(ws, { type: 'error', message: 'This room is already full.' });
      }

      if (ws.roomCode && ws.roomCode !== code) {
        await leaveRoomExplicitly(ws);
      }

      if (room.adminSub === ws.user.sub || room.approvedSubs.has(ws.user.sub)) {
        await admitMember(room, ws, true);
        return;
      }

      room.pending.set(ws.clientId, ws);
      ws.pendingRoomCode = code;

      send(ws, {
        type: 'join-pending',
        room: code,
        message: 'Waiting for room admin to approve your request...',
      });
      syncRoomRoster(room);
      return;
    }

    if (msg.type === 'cancel-request') {
      if (ws.pendingRoomCode) {
        const room = rooms.get(ws.pendingRoomCode);
        if (room) {
          room.pending.delete(ws.clientId);
          syncRoomRoster(room);
        }
        ws.pendingRoomCode = null;
      }
      return;
    }

    if (msg.type === 'approve-join' || msg.type === 'reject-join') {
      const room = rooms.get(ws.roomCode);
      if (!room || room.adminSub !== ws.user.sub) return;
      const targetId = String(msg.targetId || '');
      const targetWs = room.pending.get(targetId);
      if (!targetWs) return;

      if (msg.type === 'approve-join') {
        await admitMember(room, targetWs, false);
      } else {
        room.pending.delete(targetId);
        targetWs.pendingRoomCode = null;
        send(targetWs, { type: 'join-rejected', reason: 'The room admin declined your request to join.' });
        syncRoomRoster(room);
      }
      return;
    }

    if (msg.type === 'room-settings') {
      const room = rooms.get(ws.roomCode);
      if (!room || room.adminSub !== ws.user.sub) return;
      room.settings = cleanSettings({ ...room.settings, max: msg.settings?.max });
      await db.saveSettings(room.code, room.settings).catch(() => {});
      return syncRoomRoster(room);
    }

    if (msg.type === 'member-perm') {
      const room = rooms.get(ws.roomCode);
      if (!room || room.adminSub !== ws.user.sub || !PERMS.includes(msg.key)) return;
      const target = room.members.get(String(msg.targetId || ''));
      if (!target) return;
      const sub = target.user.sub;
      room.settings.users[sub] = { ...room.settings.users[sub], [msg.key]: msg.value === true };
      await db.saveSettings(room.code, room.settings).catch(() => {});
      return syncRoomRoster(room);
    }

    if (msg.type === 'kick-member') {
      const room = rooms.get(ws.roomCode);
      if (!room || room.adminSub !== ws.user.sub) return;
      const targetId = String(msg.targetId || '');
      if (targetId === ws.clientId) return;
      const targetWs = room.members.get(targetId);
      if (!targetWs) return;
      send(targetWs, { type: 'kicked', reason: 'You were removed from the room by the admin.' });
      await leaveRoomExplicitly(targetWs);
      return;
    }

    if (msg.type === 'leave-room') {
      await leaveRoomExplicitly(ws);
      send(ws, { type: 'left-room' });
      return;
    }

    if (msg.type === 'signal') {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      const toId = String(msg.to || '');
      const target = room.members.get(toId);
      if (target && target !== ws) {
        send(target, {
          type: 'signal',
          from: ws.clientId,
          description: msg.description,
          candidate: msg.candidate,
        });
      }
      return;
    }
  });

  ws.on('close', () => disconnectSocket(ws));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

(async () => {
  try {
    await db.init();
    if (db.enabled) {
      const savedRooms = await db.loadAllRooms();
      for (const r of savedRooms) {
        if (r.participants.length > 0) {
          const room = {
            code: r.code,
            adminSub: r.adminSub,
            settings: cleanSettings(r.settings),
            createdAt: r.createdAt,
            approvedSubs: new Set(r.participants.map((p) => p.user_sub)),
            members: new Map(),
            pending: new Map(),
            cleanupTimer: null,
          };
          rooms.set(r.code, room);
          scheduleEmptyRoomCheck(room);
        } else {
          await db.deleteRoom(r.code).catch(() => {});
        }
      }
      console.log(`PostgreSQL (Aiven SSL) connected — restored ${rooms.size} active room(s).`);
    }
  } catch (err) {
    console.error('PostgreSQL initialization warning:', err.message);
  }

  server.listen(PORT, () => console.log(`Together on http://localhost:${PORT} (sign-in via ${cfg.issuer})`));
})();
