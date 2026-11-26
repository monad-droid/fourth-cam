#!/usr/bin/env node
'use strict';
// Usage (on the server, as the service user so file ownership stays right):
//   sudo -u fourthcam DATA_DIR=/data node /opt/fourthcam/server/admin.js pair-code [minutes]
//   sudo -u fourthcam DATA_DIR=/data node /opt/fourthcam/server/admin.js devices
const S = require('./lib/store');
const [cmd, arg] = process.argv.slice(2);
const BASE = process.env.PUBLIC_URL || 'https://fourthcam.com';

if (cmd === 'pair-code') {
  const ttl = Math.max(1, Math.min(Number(arg) || 15, 24 * 60));
  const code = S.newPairCode(ttl);
  console.log(`One-time code: ${code}  (expires in ${ttl} min)`);
  console.log(`Open in the car: ${BASE}/pair?code=${code}`);
} else if (cmd === 'devices') {
  for (const d of S.readJson(S.DEVICES_FILE, [])) console.log(d.id, d.createdAt, d.revoked ? 'REVOKED' : 'active', d.label);
} else {
  console.log('usage: admin.js pair-code [minutes=15] | devices');
  process.exit(1);
}
