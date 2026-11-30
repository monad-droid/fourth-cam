#!/usr/bin/env node
'use strict';
// Run on the server as the service user, e.g.:
//   sudo -u fourthcam node /opt/fourthcam/server/admin.js <command>
//
//   account-create "<name>"              new viewer account; prints its login key (shown once)
//   accounts                             list accounts and their devices
//   pair-code [minutes] [--account ID]   one-time car pairing code (default 15 min, max 1440)
//   assign-device <deviceId> <accountId> move an existing car/profile to an account
//   reset-key <accountId>                new login key; signs that account out everywhere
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
  if (!name) die('usage: account-create "<name>"');
  const a = S.newAccount(name);
  console.log(`Account ${a.id} (${name})`);
  console.log(`Login key: ${a.key}`);
  console.log(`Viewer: ${BASE}/v   (the key is shown only now; store it somewhere safe)`);
} else if (cmd === 'accounts') {
  const ds = devices();
  for (const a of accounts()) {
    const mine = ds.filter((d) => d.accountId === a.id);
    console.log(`${a.id}  ${a.name}  created ${a.createdAt}  devices: ${mine.map((d) => d.id).join(', ') || 'none'}`);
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
  if (!acct) die('usage: reset-key <accountId>');
  const key = S.resetAccountKey(acct);
  console.log(key ? `New login key for ${acct}: ${key}` : `no such account: ${acct}`);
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
  console.log('commands: account-create "<name>" | accounts | pair-code [minutes] [--account ID] | assign-device <dev> <acct> | reset-key <acct> | devices | trash | restore <sessionId>');
  process.exit(1);
}
