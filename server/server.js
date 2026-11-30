'use strict';
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const S = require('./lib/store');
const { exportSession } = require('./lib/exporter');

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
app.get('/v', page('v.html'));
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

// =====================  viewer (/v): accounts, list, play, download  =====================
const COOKIE = 'fc_v';
function getCookie(req, name) {
  for (const part of (req.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { return null; } }
  }
  return null;
}
function setCookie(req, res, value, maxAgeSec) {
  res.append('Set-Cookie', `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${req.secure ? '; Secure' : ''}`);
}
function sameOrigin(req, res, next) {   // state-changing viewer requests must come from our own page
  const o = req.get('Origin');
  if (o && o !== `${req.protocol}://${req.get('host')}`) return res.status(403).json({ error: 'forbidden' });
  next();
}
function requireViewer(req, res, next) {
  const w = S.findWebSession(getCookie(req, COOKIE));
  if (!w) return res.status(401).json({ error: 'login required' });
  req.accountId = w.accountId;
  req.webToken = getCookie(req, COOKIE);
  req.webAuthAt = w.authAt || 0;   // sessions from before this field existed count as old
  next();
}
// Login guessing: 10 tries / 15 min per IP, plus a global brake if failures spike from many IPs.
const loginLimit = limiter('login', 10, 15 * 60_000);
let globalFails = { n: 0, reset: Date.now() + 3600_000 };
function globalBrake(req, res, next) {
  if (globalFails.reset < Date.now()) globalFails = { n: 0, reset: Date.now() + 3600_000 };
  if (globalFails.n >= 300) { log('login-brake'); return res.status(429).json({ error: 'try again later' }); }
  next();
}
app.post('/api/v/login', loginLimit, globalBrake, sameOrigin, express.json({ limit: '1kb' }), (req, res) => {
  if (authBlocked(req.ip)) return res.status(429).json({ error: 'try again later' });
  const a = S.findAccountByKey(req.body && req.body.key);
  if (!a) { noteAuthFail(req.ip); globalFails.n++; log('login-fail', req.ip); return res.status(401).json({ error: 'wrong key' }); }
  const w = S.newWebSession(a.id);
  setCookie(req, res, w.token, w.maxAgeSec);
  log('login', a.id);
  res.json({ ok: true, name: a.name });
});
app.post('/api/v/logout', sameOrigin, (req, res) => {
  S.endWebSession(getCookie(req, COOKIE));
  setCookie(req, res, '', 0);
  res.json({ ok: true });
});
const RECENT_MS = 15 * 60_000;   // delete without re-typing the key within 15 min of signing in / confirming
// Setup link (/v?setup=...): the person opening it gets their key; the admin never sees it.
app.post('/api/v/setup', loginLimit, globalBrake, sameOrigin, express.json({ limit: '1kb' }), (req, res) => {
  const r = S.redeemSetup(req.body && req.body.code);
  if (!r) { noteAuthFail(req.ip); globalFails.n++; log('setup-fail', req.ip); return res.status(400).json({ error: 'invalid or used link' }); }
  const w = S.newWebSession(r.account.id);
  setCookie(req, res, w.token, w.maxAgeSec);
  log('setup', r.account.id);
  res.json({ ok: true, name: r.account.name, key: r.key });
});
// Self-service key change: same rule as delete (key needed unless signed in within 15 min).
app.post('/api/v/change-key', loginLimit, globalBrake, sameOrigin, requireViewer, express.json({ limit: '1kb' }), (req, res) => {
  const key = req.body && req.body.key;
  if (Date.now() - req.webAuthAt >= RECENT_MS || key) {
    if (!key) return res.status(401).json({ error: 'key required' });
    const a = S.findAccountByKey(key);
    if (!a || a.id !== req.accountId) { noteAuthFail(req.ip); globalFails.n++; log('change-key-wrong', req.accountId); return res.status(401).json({ error: 'wrong key' }); }
  }
  const newKey = S.changeKey(req.accountId, req.webToken);
  S.touchWebAuth(req.webToken);
  log('key-changed', req.accountId);
  res.json({ ok: true, key: newKey, keyFreeForMs: RECENT_MS });
});
app.get('/api/v/me', apiLimit, requireViewer, (req, res) => res.json({
  name: (S.getAccount(req.accountId) || {}).name || '', trashDays: Math.max(0, Number(process.env.TRASH_DAYS ?? 7)),
  keyFreeForMs: Math.max(0, req.webAuthAt + RECENT_MS - Date.now()),
}));

function ownedManifest(req, sid) {
  if (!S.SESSION_RE.test(sid)) return null;
  const m = S.readJson(path.join(S.DATA_DIR, sid, 'manifest.json'), null);
  return m && S.deviceIdsForAccount(req.accountId).has(m.deviceId) ? m : null;
}
const exportDir = (sid) => path.join(S.EXPORTS_DIR, sid);
function exportMeta(sid) { return S.readJson(path.join(exportDir(sid), 'meta.json'), null); }
function exportState(sid, m) {
  const job = jobs.get(sid);
  if (job && (job.state === 'queued' || job.state === 'running')) return { state: job.state };
  const meta = exportMeta(sid);
  if (meta && meta.chunks === m.chunks.length) return { state: 'ready', report: meta.report };
  if (job && job.state === 'error') return { state: 'error', error: job.error };
  return { state: meta ? 'stale' : 'none' };
}

app.get('/api/v/sessions', apiLimit, requireViewer, async (req, res) => {
  try {
    const mine = S.deviceIdsForAccount(req.accountId);
    const names = (await fsp.readdir(S.DATA_DIR)).filter((n) => S.SESSION_RE.test(n)).sort().reverse();
    const out = [];
    for (const sid of names) {
      const m = S.readJson(path.join(S.DATA_DIR, sid, 'manifest.json'), null);
      if (!m || !mine.has(m.deviceId) || !m.chunks.length) continue;
      const seqs = m.chunks.map((c) => c.seq);
      const max = Math.max(...seqs);
      const times = m.chunks.map((c) => c.clientTime).filter(Boolean);
      out.push({
        sessionId: sid, deviceId: m.deviceId, createdAt: m.createdAt,
        startedAt: times.length ? new Date(Math.min(...times) - 3000).toISOString() : m.createdAt,
        endedAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
        chunks: m.chunks.length, bytes: m.chunks.reduce((a, c) => a + c.bytes, 0),
        segments: new Set(m.chunks.map((c) => c.segment)).size,
        missing: max + 1 - new Set(seqs).size,
        export: exportState(sid, m),
      });
    }
    res.json({ sessions: out });
  } catch (e) { log('v-sessions-error', e.message); res.status(500).json({ error: 'server error' }); }
});

// one export at a time, low CPU priority (this server also runs other things)
const jobs = new Map();
let exportChain = Promise.resolve();
function queueExport(sid) {
  jobs.set(sid, { state: 'queued' });
  exportChain = exportChain.then(async () => {
    jobs.set(sid, { state: 'running' });
    const m = S.readJson(path.join(S.DATA_DIR, sid, 'manifest.json'), null);
    const tmp = `${exportDir(sid)}.tmp-${crypto.randomBytes(3).toString('hex')}`;
    try {
      const { final, report } = await exportSession(sid, tmp, { lowPriority: true, threads: 2 });
      await fsp.writeFile(path.join(tmp, 'meta.json'), JSON.stringify({ chunks: m.chunks.length, file: path.basename(final), report, finishedAt: new Date().toISOString() }, null, 2));
      await fsp.rm(exportDir(sid), { recursive: true, force: true });
      await fsp.rename(tmp, exportDir(sid));
      jobs.delete(sid);
    } catch (e) {
      log('export-error', sid, e.message);
      jobs.set(sid, { state: 'error', error: 'export failed' });
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  });
}
app.post('/api/v/sessions/:sid/export', apiLimit, sameOrigin, requireViewer, (req, res) => {
  const m = ownedManifest(req, req.params.sid);
  if (!m) return res.status(404).json({ error: 'not found' });
  const st = exportState(req.params.sid, m);
  if (st.state !== 'ready' && st.state !== 'queued' && st.state !== 'running') queueExport(req.params.sid);
  res.json(exportState(req.params.sid, m));
});
app.get('/api/v/sessions/:sid/export', apiLimit, requireViewer, (req, res) => {
  const m = ownedManifest(req, req.params.sid);
  if (!m) return res.status(404).json({ error: 'not found' });
  res.json(exportState(req.params.sid, m));
});
app.get('/api/v/sessions/:sid/file', apiLimit, requireViewer, (req, res) => {
  const sid = req.params.sid;
  const m = ownedManifest(req, sid);
  const meta = m && exportMeta(sid);
  if (!meta) return res.status(404).json({ error: 'not found' });
  const name = req.query.dl ? `recording-${sid}${path.extname(meta.file)}` : null;
  res.set('Cache-Control', 'private, no-store');
  if (name) res.attachment(name);
  res.sendFile(path.join(exportDir(sid), meta.file));   // supports Range, so the player can seek
});
app.get('/api/v/sessions/:sid/manifest', apiLimit, requireViewer, (req, res) => {
  const m = ownedManifest(req, req.params.sid);
  if (!m) return res.status(404).json({ error: 'not found' });
  res.attachment(`manifest-${req.params.sid}.json`).json(m);
});

// Delete: needs the login key again (a grabbed, signed-in phone can't erase anything), moves the
// recording to _trash, and it is erased for good after TRASH_DAYS (default 7). Admin can restore before then.
const TRASH_DAYS = Math.max(0, Number(process.env.TRASH_DAYS ?? 7));
app.post('/api/v/sessions/:sid/delete', loginLimit, globalBrake, sameOrigin, requireViewer, express.json({ limit: '1kb' }), async (req, res) => {
  const sid = req.params.sid;
  const m = ownedManifest(req, sid);
  if (!m) return res.status(404).json({ error: 'not found' });
  const key = req.body && req.body.key;
  const recent = Date.now() - req.webAuthAt < RECENT_MS;
  if (!recent || key) {
    if (!key) return res.status(401).json({ error: 'key required' });
    const a = S.findAccountByKey(key);
    if (!a || a.id !== req.accountId) { noteAuthFail(req.ip); globalFails.n++; log('delete-wrong-key', req.accountId); return res.status(401).json({ error: 'wrong key' }); }
    S.touchWebAuth(req.webToken);
  }
  const last = Math.max(...m.chunks.map((c) => Date.parse(c.receivedAt) || 0));
  if (Date.now() - last < 120_000) return res.status(409).json({ error: 'still recording' });
  if ((jobs.get(sid) || {}).state === 'running') return res.status(409).json({ error: 'video is being prepared; try again in a minute' });
  try {
    await withLock(sid, async () => {
      await fsp.mkdir(S.TRASH_DIR, { recursive: true, mode: 0o700 });
      const dest = path.join(S.TRASH_DIR, `${sid}@${Date.now()}`);
      await fsp.rename(path.join(S.DATA_DIR, sid), dest);
      await fsp.writeFile(path.join(dest, 'deleted.json'), JSON.stringify({ deletedAt: new Date().toISOString(), accountId: req.accountId, purgeAfterDays: TRASH_DAYS }), { mode: 0o600 });
      manifests.delete(sid);
    });
    await fsp.rm(exportDir(sid), { recursive: true, force: true });
    jobs.delete(sid);
    log('deleted', sid, req.accountId);
    if (TRASH_DAYS === 0) purgeTrash();
    const ws = S.findWebSession(req.webToken);
    res.json({ ok: true, purgeAfterDays: TRASH_DAYS, keyFreeForMs: ws && ws.authAt ? Math.max(0, ws.authAt + RECENT_MS - Date.now()) : 0 });
  } catch (e) { log('delete-error', sid, e.message); res.status(500).json({ error: 'server error' }); }
});
async function purgeTrash() {
  let names = [];
  try { names = await fsp.readdir(S.TRASH_DIR); } catch (_) { return; }
  for (const n of names) {
    const at = Number(n.split('@')[1]);
    if (at && Date.now() - at >= TRASH_DAYS * 86400_000) {
      await fsp.rm(path.join(S.TRASH_DIR, n), { recursive: true, force: true }).catch((e) => log('purge-error', n, e.message));
      log('purged', n);
    }
  }
}
setInterval(purgeTrash, 3600_000).unref();
purgeTrash();

app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));
app.use((req, res) => res.status(404).type('text/plain').send('Not found'));
app.use((err, req, res, next) => { // body too large / bad JSON etc.
  const status = err.status || err.statusCode || 500;
  if (status >= 500) log('error', req.method, req.path, err.message);
  res.status(status).json({ error: status === 413 ? 'too large' : 'bad request' });
});

if (!ADMIN_TOKEN) log('warning: ADMIN_TOKEN not set; GET /api/sessions disabled');
app.listen(PORT, HOST, () => log(`fourthcam listening on ${HOST}:${PORT}, data=${S.DATA_DIR}`));
