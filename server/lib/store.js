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
const ACCOUNTS_FILE = path.join(AUTH_DIR, 'accounts.json');
const WEBSESSIONS_FILE = path.join(AUTH_DIR, 'websessions.json');
const EXPORTS_DIR = path.join(DATA_DIR, '_exports');
const TRASH_DIR = path.join(DATA_DIR, '_trash');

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
function randomCode(n) {
  let out = '';
  for (const b of crypto.randomBytes(n)) out += CODE_ALPHABET[b % 32]; // 256 % 32 == 0, so unbiased
  return out;
}
function newPairCode(ttlMinutes, accountId) {
  let code = '';
  const bytes = crypto.randomBytes(8);
  for (const b of bytes) code += CODE_ALPHABET[b % 32]; // 256 % 32 == 0, so unbiased
  const codes = readJson(CODES_FILE, []).filter((c) => c.expiresAt > Date.now());
  codes.push({ codeHash: sha256(code), accountId: accountId || null, createdAt: Date.now(), expiresAt: Date.now() + ttlMinutes * 60000 });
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
  devices.push({ id, accountId: hit.accountId || null, tokenHash: sha256(token), createdAt: new Date().toISOString(), label: String(label || '').slice(0, 200) });
  writeJsonAtomic(DEVICES_FILE, devices);
  return { token, id };
}

// ---- accounts (viewer login). Keys are 20 symbols from a 32-symbol alphabet = 100 bits, stored only as hashes.
const normKey = (k) => String(k || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const fmtKey = (k) => k.match(/.{5}/g).join('-');
// Setup links: the admin hands out a one-time link; the person opening it receives their key.
// The admin never sees anyone's key. 16 symbols = 80 bits.
function issueSetup(accountId, ttlHours = 72) {
  const accounts = readJson(ACCOUNTS_FILE, []);
  const a = accounts.find((x) => x.id === accountId);
  if (!a) return null;
  const code = randomCode(16);
  a.setupHash = sha256(code); a.setupExpiresAt = Date.now() + ttlHours * 3600_000;
  writeJsonAtomic(ACCOUNTS_FILE, accounts);
  return code;
}
function newAccount(name, ttlHours) {
  const accounts = readJson(ACCOUNTS_FILE, []);
  const id = 'acct_' + crypto.randomBytes(5).toString('hex');
  accounts.push({ id, name: String(name || '').slice(0, 80), keyHash: null, createdAt: new Date().toISOString() });
  writeJsonAtomic(ACCOUNTS_FILE, accounts);
  return { id, setup: issueSetup(id, ttlHours) };
}
// Consumes a setup code: generates the account's key (returned once, stored only as a hash).
function redeemSetup(code) {
  const c = normKey(code);
  if (c.length !== 16) return null;
  const h = sha256(c);
  const accounts = readJson(ACCOUNTS_FILE, []);
  const a = accounts.find((x) => x.setupHash === h && x.setupExpiresAt > Date.now() && !x.disabled);
  if (!a) return null;
  const key = randomCode(20);
  a.keyHash = sha256(key); a.keySetAt = new Date().toISOString();
  delete a.setupHash; delete a.setupExpiresAt;
  writeJsonAtomic(ACCOUNTS_FILE, accounts);
  writeJsonAtomic(WEBSESSIONS_FILE, readJson(WEBSESSIONS_FILE, []).filter((w) => w.accountId !== a.id));
  return { account: a, key: fmtKey(key) };
}
// Lost or exposed key: old key stops working, everyone is signed out, a new setup link is issued.
function resetAccountKey(accountId, ttlHours) {
  const accounts = readJson(ACCOUNTS_FILE, []);
  const a = accounts.find((x) => x.id === accountId);
  if (!a) return null;
  a.keyHash = null; a.keyResetAt = new Date().toISOString();
  writeJsonAtomic(ACCOUNTS_FILE, accounts);
  writeJsonAtomic(WEBSESSIONS_FILE, readJson(WEBSESSIONS_FILE, []).filter((w) => w.accountId !== accountId));
  return issueSetup(accountId, ttlHours);
}
// Self-service change from the viewer: new key, every other login for the account signed out.
function changeKey(accountId, keepToken) {
  const accounts = readJson(ACCOUNTS_FILE, []);
  const a = accounts.find((x) => x.id === accountId);
  if (!a) return null;
  const key = randomCode(20);
  a.keyHash = sha256(key); a.keySetAt = new Date().toISOString();
  writeJsonAtomic(ACCOUNTS_FILE, accounts);
  const keep = sha256(String(keepToken || ''));
  writeJsonAtomic(WEBSESSIONS_FILE, readJson(WEBSESSIONS_FILE, []).filter((w) => w.accountId !== accountId || w.tokenHash === keep));
  return fmtKey(key);
}
function findAccountByKey(key) {
  const k = normKey(key);
  if (k.length !== 20) return null;
  const h = sha256(k);
  return readJson(ACCOUNTS_FILE, []).find((a) => a.keyHash && a.keyHash === h && !a.disabled) || null;
}
function getAccount(id) { return readJson(ACCOUNTS_FILE, []).find((a) => a.id === id && !a.disabled) || null; }
function assignDevice(deviceId, accountId) {
  const devices = readJson(DEVICES_FILE, []);
  const d = devices.find((x) => x.id === deviceId);
  if (!d) return false;
  d.accountId = accountId;
  writeJsonAtomic(DEVICES_FILE, devices);
  return true;
}
function deviceIdsForAccount(accountId) {
  return new Set(readJson(DEVICES_FILE, []).filter((d) => d.accountId === accountId).map((d) => d.id));
}

// ---- viewer login sessions (cookie token -> account), persisted so restarts don't log people out
const WEB_TTL_MS = 30 * 24 * 3600 * 1000;
function newWebSession(accountId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const list = readJson(WEBSESSIONS_FILE, []).filter((w) => w.expiresAt > Date.now());
  list.push({ tokenHash: sha256(token), accountId, authAt: Date.now(), expiresAt: Date.now() + WEB_TTL_MS });
  writeJsonAtomic(WEBSESSIONS_FILE, list);
  return { token, maxAgeSec: WEB_TTL_MS / 1000 };
}
function findWebSession(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const h = sha256(token);
  const w = readJson(WEBSESSIONS_FILE, []).find((x) => x.tokenHash === h && x.expiresAt > Date.now());
  return w && getAccount(w.accountId) ? w : null;
}
// Key typed again (e.g. to confirm a delete): counts as a fresh sign-in for the recent-login rule.
function touchWebAuth(token) {
  const h = sha256(String(token || ''));
  const list = readJson(WEBSESSIONS_FILE, []);
  const w = list.find((x) => x.tokenHash === h);
  if (w) { w.authAt = Date.now(); writeJsonAtomic(WEBSESSIONS_FILE, list); }
  return w ? w.authAt : null;
}
function endWebSession(token) {
  const h = sha256(String(token || ''));
  writeJsonAtomic(WEBSESSIONS_FILE, readJson(WEBSESSIONS_FILE, []).filter((x) => x.tokenHash !== h && x.expiresAt > Date.now()));
}

module.exports = {
  DATA_DIR, AUTH_DIR, REPORTS_DIR, EXPORTS_DIR, TRASH_DIR, DEVICES_FILE, CODES_FILE, ACCOUNTS_FILE, SESSION_RE,
  sha256, readJson, writeJsonAtomic, writeJsonAtomicAsync, findDevice, newPairCode, redeemPairCode,
  newAccount, issueSetup, redeemSetup, resetAccountKey, changeKey, findAccountByKey, getAccount, assignDevice, deviceIdsForAccount,
  newWebSession, findWebSession, endWebSession, touchWebAuth,
};
