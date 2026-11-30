#!/usr/bin/env node
'use strict';
// Export a session to one MP4 (verifies chunk hashes, reports gaps).
//   DATA_DIR=/data node export.js <sessionId> [outDir]
const path = require('path');
const { exportSession } = require('./lib/exporter');

const sid = process.argv[2];
if (!sid) { console.error('usage: export.js <sessionId> [outDir]'); process.exit(1); }
const outDir = path.resolve(process.argv[3] || path.join(process.cwd(), `export-${sid}`));
exportSession(sid, outDir, { log: (m) => console.log(m) })
  .then(() => {
    console.log(`raw originals per segment: ${outDir}/segment-*.webm`);
    console.log('note: segments are joined back to back; wall-clock gaps between segments are listed above, not inserted as black video.');
  })
  .catch((e) => { console.error(e.message); process.exit(1); });
