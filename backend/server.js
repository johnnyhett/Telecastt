const express = require('express');
const http = require('http');
const https = require('https');
const { WebSocketServer } = require('ws');
const cors = require('cors');
const os = require('os');
const { execFile } = require('child_process');

const RateLimiter = require('./lib/rate-limiter');
const tls = require('./lib/tls');

// HTTPS is the default: screen capture, the async clipboard and PWA install
// all require a secure context. Set TELECASTT_TLS=0 to fall back to plain HTTP.
const TLS_ENABLED = process.env.TELECASTT_TLS !== '0';
const tlsMaterial = TLS_ENABLED ? tls.ensureCertificates() : null;

const app = express();

// ---------------------------------------------------------------------------
// Origin allow-list (defends the input-injection / device-control endpoints
// against drive-by requests from arbitrary websites the host user may visit).
// Only same-machine and private-LAN origins are trusted; everything else is
// rejected. Requests without an Origin header (native apps, curl, same-origin
// navigations) are allowed.
// ---------------------------------------------------------------------------
const TRUSTED_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|(?:10|127)\.[\d.]+|192\.168\.[\d.]+|172\.(?:1[6-9]|2\d|3[01])\.[\d.]+)(?::\d+)?$/;

// This machine's own names (hostname, hostname.local) are trusted too, so the
// app works when opened by name rather than by IP.
const OWN_HOSTS = new Set(tls.localHosts());

function isTrustedOrigin(origin) {
  if (!origin) return true; // non-browser or same-origin request
  if (TRUSTED_ORIGIN.test(origin)) return true;
  try {
    const { protocol, hostname } = new URL(origin);
    return (protocol === 'https:' || protocol === 'http:') && OWN_HOSTS.has(hostname.toLowerCase());
  } catch {
    return false;
  }
}

app.use(cors({
  origin(origin, callback) {
    // Never throw here — returning `false` simply omits CORS headers so the
    // browser blocks the cross-site response/preflight.
    callback(null, isTrustedOrigin(origin));
  }
}));
app.use(express.json({ limit: '256kb' }));

// Per-IP Rate Limiter Map
const rateLimiters = new Map();
const RATE_LIMIT_CLEANUP_INTERVAL = 60000;

function getRateLimiter(ip) {
  if (!rateLimiters.has(ip)) {
    rateLimiters.set(ip, { limiter: new RateLimiter(20, 50), lastUsed: Date.now() });
  }
  const entry = rateLimiters.get(ip);
  entry.lastUsed = Date.now();
  return entry.limiter;
}

// Cleanup stale per-IP limiters every 60 seconds
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimiters.entries()) {
    if (now - entry.lastUsed > 300000) { // 5 min idle
      rateLimiters.delete(ip);
    }
  }
}, RATE_LIMIT_CLEANUP_INTERVAL).unref();

// Per-IP Rate Limiter Middleware
app.use((req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const limiter = getRateLimiter(ip);
  if (!limiter.consume(1)) {
    return res.status(429).json({ error: 'Too many requests. Please slow down.' });
  }
  next();
});

// Async error handler wrapper for Express routes
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

const server = tlsMaterial
  ? https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, app)
  : http.createServer(app);
const wss = new WebSocketServer({
  server,
  maxPayload: 256 * 1024,
  // Reject cross-site WebSocket connections from untrusted origins so a
  // malicious page cannot open a signaling socket and drive input injection.
  verifyClient: (info) => isTrustedOrigin(info.origin)
});

const { RoomRegistry } = require('./lib/room-registry');

// A session is one **host** PC plus up to (MAX_PEERS_PER_ROOM - 1) **secondary**
// PCs, each secondary acting as an extended-display surface. The registry owns
// room lifecycle, host authentication and signaling routing (see
// lib/room-registry.js), and is unit-tested in isolation.
const MAX_PEERS_PER_ROOM = Number(process.env.MAX_PEERS_PER_ROOM) || 8;
const registry = new RoomRegistry({
  ttlMs: 30 * 60 * 1000, // 30 minute room TTL
  maxRooms: 500,         // hard cap to bound memory / abuse
  maxPeersPerRoom: MAX_PEERS_PER_ROOM,
});

// --- TLS trust bootstrap ---
// Only the *public* CA certificate is served, so other devices can trust this
// host once. The CA private key never leaves the machine.
app.get('/ca.crt', (req, res) => {
  if (!tlsMaterial) return res.status(404).json({ error: 'TLS is disabled.' });
  res.type('application/x-x509-ca-cert');
  res.set('Content-Disposition', 'attachment; filename="telecastt-ca.crt"');
  res.send(tlsMaterial.ca);
});

app.get('/api/tls-info', (req, res) => {
  res.json(tlsMaterial
    ? { enabled: true, caFingerprint: tls.fingerprint(tlsMaterial.ca), hosts: tlsMaterial.hosts }
    : { enabled: false });
});

// Network Interfaces API — prefer Wi-Fi/Ethernet over virtual adapters
app.get('/api/network-info', asyncHandler((req, res) => {
  const interfaces = os.networkInterfaces();
  let localIp = 'localhost';
  const allIps = [];
  let bestPriority = 99;

  const typePriority = { wifi: 1, ethernet: 2, bluetooth: 3, other: 4 };

  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        const lowerName = name.toLowerCase();
        let type = 'other';

        // Skip virtual adapters (VirtualBox, vEthernet, Hyper-V, etc.)
        if (lowerName.includes('virtual') || lowerName.includes('vethernet') ||
            lowerName.includes('vmware') || lowerName.includes('vbox')) {
          continue;
        }

        if (lowerName.includes('wi-fi') || lowerName.includes('wlan') || lowerName.includes('wireless')) {
          type = 'wifi';
        } else if (lowerName.includes('bluetooth') || lowerName.includes('pan') || lowerName.includes('bnep')) {
          type = 'bluetooth';
        } else if (lowerName.includes('ethernet') || lowerName.includes('eth') || lowerName.includes('lan')) {
          type = 'ethernet';
        }

        allIps.push({ interfaceName: name, address: iface.address, type });

        // Pick the highest-priority adapter
        const priority = typePriority[type] || 99;
        if (priority < bestPriority) {
          localIp = iface.address;
          bestPriority = priority;
        }
      }
    }
  }

  const isBluetoothActive = allIps.some(item => item.type === 'bluetooth');
  res.json({ localIp, allIps, isBluetoothActive });
}));

// Official Room Creation Endpoint
app.get('/api/create-room', asyncHandler((req, res) => {
  const result = registry.createRoom();
  if (result.error === 'capacity') {
    return res.status(503).json({ error: 'Server at capacity. Please try again shortly.' });
  }
  res.json(result); // { roomId, hostToken, expiresAt }
}));

// Room Validation Endpoint
app.get('/api/validate-room/:roomId', asyncHandler((req, res) => {
  const result = registry.validateRoom(req.params.roomId);
  if (!result.valid) {
    return res.status(result.code).json({ valid: false, message: result.message });
  }
  res.json({ valid: true, status: result.status, clientCount: result.peerCount });
}));

// --- Controllers ---
const iddController = require('./lib/idd-controller');
const bluetoothController = require('./lib/bluetooth-controller');
const inputController = require('./lib/input-controller');

// Device-control endpoints (virtual display, Bluetooth) perform privileged —
// even UAC-elevated — actions. Require the caller to present a live room's host
// token so the request is authenticated as coming from the genuine host. This
// blocks drive-by CSRF and unauthenticated LAN clients; the CORS allow-list
// only strips response headers, it does not stop the request from executing.
function requireHostToken(req, res, next) {
  const token = req.get('X-Telecastt-Host-Token') || (req.query && req.query.hostToken);
  if (!registry.isHostToken(token)) {
    return res.status(403).json({ success: false, error: 'Host authentication required.' });
  }
  next();
}
app.use('/api/vdd', requireHostToken);
app.use('/api/bluetooth', requireHostToken);

// --- Virtual Display Driver (VDD) Control APIs ---
app.get('/api/vdd/status', asyncHandler(async (req, res) => {
  const result = await iddController.getStatus();
  res.json(result);
}));

app.post('/api/vdd/install', asyncHandler(async (req, res) => {
  const result = await iddController.installDriver();
  res.json(result);
}));

app.post('/api/vdd/enable', asyncHandler(async (req, res) => {
  const result = await iddController.enableDisplay();
  res.json(result);
}));

app.post('/api/vdd/disable', asyncHandler(async (req, res) => {
  const result = await iddController.disableDisplay();
  res.json(result);
}));

// Windows displayswitch.exe topology flags. The client only sends a symbolic
// `displayMode`; the flag is resolved server-side against this allow-list so
// no client-controlled string ever reaches the process arguments.
const DISPLAY_SWITCH_FLAGS = {
  extend: '/extend',       // true second monitor (the "extend your display" path)
  duplicate: '/clone',     // mirror the primary
  secondonly: '/external', // project only to the secondary display
  internal: '/internal'    // primary display only
};

function clampInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// VDD Configure — supports display mode switching (extend/duplicate/secondonly)
app.post('/api/vdd/configure', asyncHandler(async (req, res) => {
  const { width, height, refreshRate, displayMode } = req.body || {};

  // If a displayMode is specified, switch topology via the built-in Windows
  // utility. `execFile` (no shell) + an allow-listed flag prevents injection.
  if (displayMode) {
    const flag = DISPLAY_SWITCH_FLAGS[String(displayMode)];
    if (!flag) {
      return res.status(400).json({ success: false, error: 'Unsupported display mode.' });
    }
    execFile('displayswitch.exe', [flag], { windowsHide: true }, (err) => {
      if (err) {
        return res.json({ success: false, error: err.message });
      }
      res.json({ success: true, displayMode });
    });
    return;
  }

  // Otherwise persist a resolution profile. Dimensions are coerced to bounded
  // integers before they are ever passed to the PowerShell layer.
  const result = await iddController.configureDisplay(
    clampInt(width, 1920, 640, 7680),
    clampInt(height, 1080, 480, 4320),
    clampInt(refreshRate, 60, 24, 240)
  );
  res.json(result);
}));

// --- Bluetooth PAN Control APIs ---
app.get('/api/bluetooth/status', asyncHandler(async (req, res) => {
  const result = await bluetoothController.getBluetoothStatus();
  res.json(result);
}));

app.post('/api/bluetooth/enable', asyncHandler(async (req, res) => {
  const result = await bluetoothController.enableBluetooth();
  res.json(result);
}));

app.post('/api/bluetooth/disable', asyncHandler(async (req, res) => {
  const result = await bluetoothController.disableBluetooth();
  res.json(result);
}));

// Global Express error handler (catches all asyncHandler errors)
app.use((err, req, res, _next) => {
  console.error('[Express Error]', err.message || err);
  res.status(500).json({ success: false, error: 'Internal server error' });
});

// WebSocket Signaling Server
wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('error', console.error);
  ws.on('pong', () => { ws.isAlive = true; });

  const clientIp = (req && req.socket && req.socket.remoteAddress) || 'unknown';
  // Bounds raw WebSocket flooding while comfortably allowing bursty pointer
  // input (~100+/s). Independent of the per-IP HTTP limiter above.
  const msgLimiter = new RateLimiter(300, 500);

  // Registry-facing peer adapter — a thin object the registry addresses via
  // `send()` without knowing anything about WebSockets. The registry stamps it
  // with `.id`, `.role` and `._roomId` on a successful join.
  const peer = {
    send(obj) {
      if (ws.readyState === ws.OPEN) {
        try { ws.send(JSON.stringify(obj)); } catch { /* guard against send errors */ }
      }
    },
  };

  ws.on('message', (message) => {
    let data;
    try {
      data = JSON.parse(message);
    } catch (e) {
      console.error('Invalid message format received', e.message);
      return;
    }
    if (!data || typeof data.type !== 'string') return;
    if (!msgLimiter.consume(1)) return; // drop floods

    try {
      if (data.type === 'join') {
        // Throttle join attempts per IP to blunt room-code brute forcing.
        if (!getRateLimiter(clientIp).consume(1)) {
          peer.send({ type: 'error', message: 'Too many attempts. Please slow down.' });
          return;
        }
        const result = registry.join(data.roomId, peer, { role: data.role, hostToken: data.hostToken });
        if (!result.ok) {
          peer.send({ type: 'error', message: result.message });
          return;
        }

        const room = result.room;
        // Tell the newcomer who it is and who is already present.
        peer.send({
          type: 'joined',
          peerId: result.peerId,
          role: result.role,
          peers: registry.othersOf(room, peer).map((p) => ({ id: p.id, role: p.role })),
        });
        // Announce the newcomer to the peers already in the room.
        registry.othersOf(room, peer).forEach((p) => {
          p.send({ type: 'peer-joined', peerId: result.peerId, role: result.role });
        });
        // Legacy 2-peer handshake: the original client kicks off the WebRTC
        // offer/answer once a second peer is present.
        if (room.peers.size === 2) {
          registry.peersOf(room).forEach((p) => p.send({ type: 'ready', status: 'connected' }));
        }
      }
      // Signaling relay — targeted (data.to) or broadcast to the room, stamped
      // with the sender's id so a host can tell which secondary PC replied.
      else if (data.type === 'offer' || data.type === 'answer' || data.type === 'ice-candidate') {
        registry.relay(peer, data);
      }
      // Input injection via WebSocket. Legitimate client input arrives P2P over
      // the host's control data channel and is relayed by the host, so only the
      // authenticated **host** peer should ever drive OS input over the
      // signaling socket. Client peers are rejected here even if joined.
      else if (data.type === 'input-inject') {
        if (peer.role === 'host' && registry.canInject(peer)) {
          inputController.injectInput(data.payload);
        }
      }
    } catch (e) {
      console.error('Error handling signaling message:', e.message);
    }
  });

  ws.on('close', () => {
    const { room, removed } = registry.leave(peer);
    if (room && !removed) {
      registry.peersOf(room).forEach((p) => {
        p.send({ type: 'peer-disconnected' });
        p.send({ type: 'peer-left', peerId: peer.id });
      });
    }
  });
});

// Periodic Sweeper: Keep-alive ping & Expired Room Cleanup
const pingInterval = setInterval(() => {
  // Reap expired / long-idle empty rooms.
  registry.sweep();

  // Ping clients; terminate the unresponsive.
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);
pingInterval.unref();

wss.on('close', () => {
  clearInterval(pingInterval);
  inputController.killInjector();
});

// Graceful shutdown — kill injector process to prevent orphans
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] Received ${signal}. Shutting down gracefully...`);
  inputController.killInjector();
  wss.close();
  server.close(() => {
    process.exit(0);
  });
  // Force exit after 3 seconds if graceful shutdown hangs
  setTimeout(() => process.exit(1), 3000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Catch unhandled errors to prevent orphaned PowerShell processes
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught Exception:', err);
  inputController.killInjector();
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] Unhandled Promise Rejection:', reason);
  inputController.killInjector();
  process.exit(1);
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  const scheme = tlsMaterial ? 'https/wss' : 'http/ws';
  console.log(`Signaling Server running on port ${PORT} (${scheme})`);
  if (tlsMaterial) {
    if (tlsMaterial.caCreated) {
      console.log(`[TLS] Created a new local CA in ${tlsMaterial.dir}`);
      console.log('[TLS] Trust it once on each device: run scripts/Trust-TelecasttCA.ps1, or open /ca.crt');
    }
    console.log(`[TLS] CA fingerprint ${tls.fingerprint(tlsMaterial.ca)}`);
  }
});

module.exports = { app, server };
