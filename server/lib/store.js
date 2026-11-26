'use strict';
// Shared by server.js, admin.js and export.js: data paths, device tokens, pairing codes.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const AUTH_DIR = path.join(DATA_DIR, '_auth');
const REPORTS_DIR = path.join(DATA_DIR, '_reports');
const DEVICES_FILE = path.join(AUTH_DIR, 'devices.json');
const CODES_FILE = path.join(AUTH_DIR, 'codes.json');

// Session IDs never start with "_" so they can't collide with _auth / _reports.
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function writeJsonAtomicAsync(file, obj) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, file);
}

// ---- devices (cached, reloaded when the file changes) ----
let devCache = { mtimeMs: -1, byHash: new Map() };
function findDevice(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(DEVICES_FILE).mtimeMs; } catch (_) { /* none yet */ }
  if (mtimeMs !== devCache.mtimeMs) {
    const list = readJson(DEVICES_FILE, []);
    devCache = { mtimeMs, byHash: new Map(list.filter((d) => !d.revoked).map((d) => [d.tokenHash, d])) };
  }
  return devCache.byHash.get(sha256(token)) || null;
}

// ---- pairing codes ----
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
function newPairCode(ttlMinutes) {
  let code = '';
  const bytes = crypto.randomBytes(8);
  for (const b of bytes) code += CODE_ALPHABET[b % 32]; // 256 % 32 == 0, so unbiased
  const codes = readJson(CODES_FILE, []).filter((c) => c.expiresAt > Date.now());
  codes.push({ codeHash: sha256(code), createdAt: Date.now(), expiresAt: Date.now() + ttlMinutes * 60000 });
  writeJsonAtomic(CODES_FILE, codes);
  return code;
}

// Consumes a code (one-time). Returns the new device token, or null.
function redeemPairCode(code, label) {
  if (typeof code !== 'string') return null;
  code = code.trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(code)) return null;
  const h = sha256(code);
  const codes = readJson(CODES_FILE, []);
  const hit = codes.find((c) => c.codeHash === h && c.expiresAt > Date.now());
  writeJsonAtomic(CODES_FILE, codes.filter((c) => c !== hit && c.expiresAt > Date.now()));
  if (!hit) return null;
  const token = crypto.randomBytes(32).toString('base64url');
  const devices = readJson(DEVICES_FILE, []);
  const id = 'dev_' + crypto.randomBytes(6).toString('hex');
  devices.push({ id, tokenHash: sha256(token), createdAt: new Date().toISOString(), label: String(label || '').slice(0, 200) });
  writeJsonAtomic(DEVICES_FILE, devices);
  return { token, id };
}

module.exports = {
  DATA_DIR, AUTH_DIR, REPORTS_DIR, DEVICES_FILE, CODES_FILE, SESSION_RE,
  sha256, readJson, writeJsonAtomic, writeJsonAtomicAsync, findDevice, newPairCode, redeemPairCode,
};
