#!/usr/bin/env node
'use strict';
// Run on the server as the service user, e.g.:
//   sudo -u fourthcam node /opt/fourthcam/server/admin.js <command>
//
//   account-create "<name>" [hours]      new account; prints a one-time setup link (default 72 h).
//                                        The person opening it receives their login key; you never see it.
//   setup-link <accountId> [hours]       re-issue a setup link (e.g. the first one expired unused)
//   accounts                             list accounts and their devices
//   pair-code [minutes] [--account ID]   one-time car pairing code (default 15 min, max 1440)
//   assign-device <deviceId> <accountId> move an existing car/profile to an account
//   reset-key <accountId> [hours]        lost/exposed key: old key stops now, signed out everywhere, new setup link
//   devices                              list paired cars/profiles
//   trash                                recordings deleted by users (erased after TRASH_DAYS, default 7)
//   restore <sessionId>                  bring a deleted recording back
const S = require('./lib/store');
const fs = require('fs');
const path = require('path');
const BASE = process.env.PUBLIC_URL || 'https://fourthcam.com';
const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const die = (m) => { console.error(m); process.exit(1); };
const accounts = () => S.readJson(S.ACCOUNTS_FILE, []);
const devices = () => S.readJson(S.DEVICES_FILE, []);

if (cmd === 'account-create') {
  const name = args[1];
  if (!name) die('usage: account-create "<name>" [hours]');
  const hours = Math.max(1, Math.min(Number(args[2]) || 72, 24 * 14));
  const a = S.newAccount(name, hours);
  console.log(`Account ${a.id} (${name})`);
  console.log(`Setup link (one use, expires in ${hours} h): ${BASE}/v?setup=${a.setup}`);
  console.log('Send it to them. Opening it shows them their login key once; it is never shown to you.');
} else if (cmd === 'accounts') {
  const ds = devices();
  for (const a of accounts()) {
    const mine = ds.filter((d) => d.accountId === a.id);
    const st = a.keyHash ? 'key set' : (a.setupExpiresAt > Date.now() ? 'waiting for setup' : 'no key: setup link expired, run setup-link');
    console.log(`${a.id}  ${a.name}  (${st})  devices: ${mine.map((d) => d.id).join(', ') || 'none'}`);
  }
  const loose = ds.filter((d) => !d.accountId);
  if (loose.length) console.log(`unassigned devices: ${loose.map((d) => d.id).join(', ')}  (use assign-device)`);
} else if (cmd === 'pair-code') {
  const ttl = Math.max(1, Math.min(Number(args[1]) || 15, 24 * 60));
  let acct = flag('--account');
  const list = accounts();
  if (!acct && list.length === 1) acct = list[0].id;
  if (!acct && list.length > 1) die(`several accounts exist; add --account <id>:\n${list.map((a) => `  ${a.id}  ${a.name}`).join('\n')}`);
  if (acct && !S.getAccount(acct)) die(`no such account: ${acct}`);
  const code = S.newPairCode(ttl, acct);
  console.log(`One-time code: ${code}  (expires in ${ttl} min${acct ? `, account ${acct}` : ', no account yet'})`);
  console.log(`Open in the car: ${BASE}/pair?code=${code}`);
} else if (cmd === 'assign-device') {
  const [dev, acct] = [args[1], args[2]];
  if (!dev || !acct) die('usage: assign-device <deviceId> <accountId>');
  if (!S.getAccount(acct)) die(`no such account: ${acct}`);
  console.log(S.assignDevice(dev, acct) ? `${dev} -> ${acct}` : `no such device: ${dev}`);
} else if (cmd === 'reset-key') {
  const acct = args[1];
  if (!acct) die('usage: reset-key <accountId> [hours]');
  const hours = Math.max(1, Math.min(Number(args[2]) || 72, 24 * 14));
  const code = S.resetAccountKey(acct, hours);
  if (!code) die(`no such account: ${acct}`);
  console.log(`Old key for ${acct} no longer works; all its logins are signed out.`);
  console.log(`New setup link (one use, expires in ${hours} h): ${BASE}/v?setup=${code}`);
} else if (cmd === 'setup-link') {
  const acct = args[1];
  if (!acct) die('usage: setup-link <accountId> [hours]');
  const hours = Math.max(1, Math.min(Number(args[2]) || 72, 24 * 14));
  const code = S.issueSetup(acct, hours);
  if (!code) die(`no such account: ${acct}`);
  console.log(`Setup link (one use, expires in ${hours} h): ${BASE}/v?setup=${code}`);
  console.log('Note: if they already set a key, opening this replaces it and signs them out elsewhere.');
} else if (cmd === 'devices') {
  for (const d of devices()) console.log(d.id, d.createdAt, d.accountId || '(no account)', d.revoked ? 'REVOKED' : 'active', (d.label || '').slice(0, 60));
} else if (cmd === 'trash') {
  let names = [];
  try { names = fs.readdirSync(S.TRASH_DIR); } catch (_) {}
  if (!names.length) console.log('trash is empty');
  for (const n of names.sort()) {
    const info = S.readJson(path.join(S.TRASH_DIR, n, 'deleted.json'), {});
    const days = Number(info.purgeAfterDays ?? 7);
    const left = (Number(n.split('@')[1]) + days * 86400_000 - Date.now()) / 3600_000;
    console.log(`${n.split('@')[0]}  deleted ${info.deletedAt || '?'} by ${info.accountId || '?'}  erased in ~${Math.max(0, left).toFixed(0)} h`);
  }
} else if (cmd === 'restore') {
  const sid = args[1];
  if (!sid || !S.SESSION_RE.test(sid)) die('usage: restore <sessionId>');
  let names = [];
  try { names = fs.readdirSync(S.TRASH_DIR).filter((n) => n.split('@')[0] === sid).sort(); } catch (_) {}
  if (!names.length) die(`not in trash: ${sid}`);
  const dest = path.join(S.DATA_DIR, sid);
  if (fs.existsSync(dest)) die(`${sid} already exists in /data; not overwriting`);
  const src = path.join(S.TRASH_DIR, names[names.length - 1]);
  fs.rmSync(path.join(src, 'deleted.json'), { force: true });
  fs.renameSync(src, dest);
  console.log(`restored ${sid}; it is visible in the viewer again.`);
} else {
  console.log('commands: account-create "<name>" [hours] | setup-link <acct> [hours] | accounts | pair-code [minutes] [--account ID] | assign-device <dev> <acct> | reset-key <acct> | devices | trash | restore <sessionId>');
  process.exit(1);
}
