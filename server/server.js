'use strict';
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const S = require('./lib/store');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const MAX_CHUNK = 25 * 1024 * 1024;
const PUBLIC = path.join(__dirname, 'public');

fs.mkdirSync(S.AUTH_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(S.REPORTS_DIR, { recursive: true, mode: 0o700 });

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback'); // Caddy on the same host sets X-Forwarded-For

// ---- minimal logging: errors and rejected requests only ----
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---- basic fixed-window rate limiting (in memory) ----
function limiter(name, max, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const key = req.ip;
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
    if (++h.n > max) {
      if (h.n === max + 1) log('ratelimit', name, key);
      res.set('Retry-After', String(Math.ceil((h.reset - now) / 1000)));
      return res.status(429).json({ error: 'rate limited' });
    }
    next();
  };
}
// Generous for uploads: a backlog after a dead hotspot can flush hundreds of chunks quickly.
const apiLimit = limiter('api', 1500, 60_000);
const pairLimit = limiter('pair', 10, 15 * 60_000);
const authFailLimit = new Map(); // ip -> {n, reset}

function noteAuthFail(ip) {
  const now = Date.now();
  let h = authFailLimit.get(ip);
  if (!h || h.reset < now) { h = { n: 0, reset: now + 15 * 60_000 }; authFailLimit.set(ip, h); }
  h.n++;
}
function authBlocked(ip) {
  const h = authFailLimit.get(ip);
  return h && h.reset > Date.now() && h.n >= 30;
}

function requireDevice(req, res, next) {
  if (authBlocked(req.ip)) return res.status(429).json({ error: 'rate limited' });
  const dev = S.findDevice(req.get('X-Device-Token'));
  if (!dev) { noteAuthFail(req.ip); log('auth-fail device', req.ip, req.path); return res.status(401).json({ error: 'unauthorized' }); }
  req.device = dev;
  next();
}

function requireAdmin(req, res, next) {
  if (authBlocked(req.ip)) return res.status(429).json({ error: 'rate limited' });
  const got = Buffer.from((req.get('Authorization') || '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(ADMIN_TOKEN);
  if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 24 || got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    noteAuthFail(req.ip); log('auth-fail admin', req.ip);
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// ---- security / discretion headers on everything ----
app.use((req, res, next) => {
  res.set({
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': 'camera=(self), microphone=(self)',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; media-src 'self' blob: mediastream:; img-src 'self' data: blob: https://tiles.openfreemap.org; connect-src 'self' https://tiles.openfreemap.org; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Cache-Control': 'no-store',
  });
  next();
});

// ---- vendored map library (versioned path, so it can be cached for a long time) ----
app.use('/vendor', express.static(path.join(PUBLIC, 'vendor'), {
  fallthrough: false, index: false,
  setHeaders: (res) => res.set('Cache-Control', 'public, max-age=31536000, immutable'),
}));

// ---- pages ----
const page = (f) => (req, res) => res.sendFile(path.join(PUBLIC, f));
app.get('/', page('index.html'));
app.get('/r', page('r.html'));
app.get('/test', page('test.html'));
app.get('/pair', page('pair.html'));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));

// ---- per-session manifest, writes serialized per session ----
const locks = new Map();
function withLock(sid, fn) {
  const prev = locks.get(sid) || Promise.resolve();
  const p = prev.then(fn, fn);
  const tail = p.catch(() => {});
  locks.set(sid, tail);
  tail.then(() => { if (locks.get(sid) === tail) locks.delete(sid); });
  return p;
}
const manifests = new Map(); // sid -> manifest (cache)
function manifestPath(sid) { return path.join(S.DATA_DIR, sid, 'manifest.json'); }
async function loadManifest(sid, device) {
  if (manifests.has(sid)) return manifests.get(sid);
  let m = S.readJson(manifestPath(sid), null);
  if (!m) {
    await fsp.mkdir(path.join(S.DATA_DIR, sid), { recursive: true, mode: 0o700 });
    m = { sessionId: sid, deviceId: device.id, createdAt: new Date().toISOString(), chunks: [] };
    await S.writeJsonAtomicAsync(manifestPath(sid), m);
  }
  manifests.set(sid, m);
  if (manifests.size > 200) manifests.delete(manifests.keys().next().value);
  return m;
}

function sessionParam(req, res) {
  const sid = req.params.sessionId;
  if (!S.SESSION_RE.test(sid)) { res.status(400).json({ error: 'bad session id' }); return null; }
  return sid;
}

const EXT = (mime) => (/^video\/mp4|^audio\/mp4/i.test(mime) ? 'mp4' : 'webm');

// POST /api/chunk/:sessionId/:seq  — write-once
app.post('/api/chunk/:sessionId/:seq', apiLimit, requireDevice,
  express.raw({ type: () => true, limit: MAX_CHUNK }),
  async (req, res) => {
    const sid = sessionParam(req, res); if (!sid) return;
    if (!/^\d{1,7}$/.test(req.params.seq)) return res.status(400).json({ error: 'bad seq' });
    const seq = Number(req.params.seq);
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) return res.status(400).json({ error: 'empty' });
    const hash = S.sha256(body);
    const claimed = (req.get('X-SHA256') || '').toLowerCase();
    if (claimed && claimed !== hash) return res.status(400).json({ error: 'hash mismatch' }); // corrupted in transit; client retries
    const segment = Math.min(Math.max(parseInt(req.get('X-Segment') || '0', 10) || 0, 0), 99999);
    const mime = String(req.get('X-Mime') || req.get('Content-Type') || 'video/webm').slice(0, 100);
    const clientTime = Number(req.get('X-Client-Time')) || null;

    try {
      const out = await withLock(sid, async () => {
        const m = await loadManifest(sid, req.device);
        if (m.deviceId !== req.device.id) return [403, { error: 'session belongs to another device' }];
        const existing = m.chunks.find((c) => c.seq === seq);
        if (existing) return existing.sha256 === hash ? [200, { ok: true, dup: true, sha256: hash }] : [409, { error: 'seq exists' }];
        const file = `${seq}.${EXT(mime)}`;
        const full = path.join(S.DATA_DIR, sid, file);
        try {
          const fh = await fsp.open(full, 'wx', 0o440); // fails if the file exists: never overwrite
          try { await fh.writeFile(body); await fh.sync(); } finally { await fh.close(); }
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          // File exists but missing from manifest (crash between write and manifest update).
          const onDisk = await fsp.readFile(full);
          if (S.sha256(onDisk) !== hash) return [409, { error: 'seq exists' }];
        }
        m.chunks.push({ seq, segment, file, bytes: body.length, sha256: hash, receivedAt: new Date().toISOString(), clientTime, mime });
        await S.writeJsonAtomicAsync(manifestPath(sid), m);
        return [200, { ok: true, sha256: hash }];
      });
      res.status(out[0]).json(out[1]);
    } catch (e) {
      log('chunk-error', sid, seq, e.message);
      res.status(500).json({ error: 'server error' });
    }
  });

// POST /api/events/:sessionId  — appended to events.jsonl with server receive time
app.post('/api/events/:sessionId', apiLimit, requireDevice, express.json({ limit: '512kb' }), async (req, res) => {
  const sid = sessionParam(req, res); if (!sid) return;
  const events = Array.isArray(req.body && req.body.events) ? req.body.events.slice(0, 2000) : null;
  if (!events) return res.status(400).json({ error: 'events[] required' });
  try {
    await withLock(sid, async () => {
      const m = await loadManifest(sid, req.device);
      if (m.deviceId !== req.device.id) throw Object.assign(new Error('forbidden'), { status: 403 });
      const receivedAt = new Date().toISOString();
      const lines = events.map((e) => JSON.stringify({ receivedAt, ...e })).join('\n') + '\n';
      await fsp.appendFile(path.join(S.DATA_DIR, sid, 'events.jsonl'), lines, { mode: 0o600 });
    });
    res.json({ ok: true, n: events.length });
  } catch (e) {
    if (e.status === 403) return res.status(403).json({ error: 'forbidden' });
    log('events-error', sid, e.message);
    res.status(500).json({ error: 'server error' });
  }
});

// POST /api/report  — diagnostics JSON from /test
app.post('/api/report', apiLimit, requireDevice, express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.json`;
    await fsp.writeFile(path.join(S.REPORTS_DIR, name),
      JSON.stringify({ receivedAt: new Date().toISOString(), deviceId: req.device.id, report: req.body }, null, 2), { flag: 'wx', mode: 0o600 });
    res.json({ ok: true, file: name });
  } catch (e) {
    log('report-error', e.message);
    res.status(500).json({ error: 'server error' });
  }
});

// POST /api/pair  {code} -> {token}
app.post('/api/pair', pairLimit, express.json({ limit: '2kb' }), (req, res) => {
  try {
    const r = S.redeemPairCode(req.body && req.body.code, req.get('User-Agent'));
    if (!r) { log('pair-fail', req.ip); return res.status(400).json({ error: 'invalid or expired code' }); }
    log('paired', r.id);
    res.json({ token: r.token });
  } catch (e) {
    log('pair-error', e.message);
    res.status(500).json({ error: 'server error' });
  }
});

// GET /api/sessions  (admin token)
app.get('/api/sessions', apiLimit, requireAdmin, async (req, res) => {
  try {
    const names = (await fsp.readdir(S.DATA_DIR)).filter((n) => S.SESSION_RE.test(n)).sort().reverse();
    const out = [];
    for (const sid of names) {
      const m = S.readJson(manifestPath(sid), null);
      if (!m) continue;
      const seqs = m.chunks.map((c) => c.seq).sort((a, b) => a - b);
      const max = seqs.length ? seqs[seqs.length - 1] : -1;
      const have = new Set(seqs);
      const missing = [];
      for (let i = 0; i <= max; i++) if (!have.has(i)) missing.push(i);
      out.push({
        sessionId: sid, deviceId: m.deviceId, createdAt: m.createdAt,
        chunks: seqs.length, bytes: m.chunks.reduce((a, c) => a + c.bytes, 0),
        segments: new Set(m.chunks.map((c) => c.segment)).size,
        firstReceived: m.chunks[0] ? m.chunks[0].receivedAt : null,
        lastReceived: m.chunks.length ? m.chunks[m.chunks.length - 1].receivedAt : null,
        missingSeqs: missing,
      });
    }
    res.json({ sessions: out });
  } catch (e) {
    log('sessions-error', e.message);
    res.status(500).json({ error: 'server error' });
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));
app.use((req, res) => res.status(404).type('text/plain').send('Not found'));
app.use((err, req, res, next) => { // body too large / bad JSON etc.
  const status = err.status || err.statusCode || 500;
  if (status >= 500) log('error', req.method, req.path, err.message);
  res.status(status).json({ error: status === 413 ? 'too large' : 'bad request' });
});

if (!ADMIN_TOKEN) log('warning: ADMIN_TOKEN not set; GET /api/sessions disabled');
app.listen(PORT, HOST, () => log(`fourthcam listening on ${HOST}:${PORT}, data=${S.DATA_DIR}`));
