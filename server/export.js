#!/usr/bin/env node
'use strict';
// Concatenate a session's chunks and export one MP4.
//   DATA_DIR=/data node export.js <sessionId> [outDir]
// Steps: verify every chunk's SHA-256 against manifest.json -> concatenate each recorder
// segment's chunks into one file (byte-exact, these are the original bytes) -> transcode each
// segment to H.264/AAC MP4 -> join segments into <sessionId>.mp4. Prints a gap report.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const S = require('./lib/store');

const sid = process.argv[2];
if (!sid || !S.SESSION_RE.test(sid)) { console.error('usage: export.js <sessionId> [outDir]'); process.exit(1); }
const dir = path.join(S.DATA_DIR, sid);
const outDir = path.resolve(process.argv[3] || path.join(process.cwd(), `export-${sid}`));
const manifest = S.readJson(path.join(dir, 'manifest.json'), null);
if (!manifest || !manifest.chunks.length) { console.error('no chunks for', sid); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });

const run = (bin, args) => execFileSync(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const probe = (f) => JSON.parse(run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', f]));

const chunks = [...manifest.chunks].sort((a, b) => a.seq - b.seq);

// 1. integrity
let bad = 0;
for (const c of chunks) {
  const h = S.sha256(fs.readFileSync(path.join(dir, c.file)));
  if (h !== c.sha256) { bad++; console.log(`HASH MISMATCH seq ${c.seq} (${c.file})`); }
}
console.log(`integrity: ${chunks.length - bad}/${chunks.length} chunks match manifest SHA-256`);

// 2. gaps
const max = chunks[chunks.length - 1].seq;
const have = new Set(chunks.map((c) => c.seq));
const missing = []; for (let i = 0; i <= max; i++) if (!have.has(i)) missing.push(i);
console.log(missing.length ? `MISSING seq numbers: ${missing.join(', ')}` : `seq 0..${max}: none missing`);

const segs = new Map();
for (const c of chunks) { if (!segs.has(c.segment)) segs.set(c.segment, []); segs.get(c.segment).push(c); }

// 3. per segment: raw concat + mp4
const parts = [];
let target = null, prevEnd = null;
for (const [seg, list] of [...segs.entries()].sort((a, b) => a[0] - b[0])) {
  const ext = path.extname(list[0].file);
  const raw = path.join(outDir, `segment-${seg}${ext}`);
  fs.writeFileSync(raw, Buffer.concat(list.map((c) => fs.readFileSync(path.join(dir, c.file)))));
  const t0 = list[0].clientTime, t1 = list[list.length - 1].clientTime;
  if (prevEnd && t0) console.log(`  wall-clock gap before segment ${seg}: ~${((t0 - prevEnd) / 1000).toFixed(1)} s (between last chunk of previous segment and first of this one)`);
  prevEnd = t1;
  const slow = [];
  for (let i = 1; i < list.length; i++) if (list[i].clientTime && list[i - 1].clientTime && list[i].clientTime - list[i - 1].clientTime > 4500) slow.push(`${list[i - 1].seq}->${list[i].seq} ${((list[i].clientTime - list[i - 1].clientTime) / 1000).toFixed(1)}s`);
  if (list[0].seq !== 0 && seg === 0) console.log('  WARNING: first chunk of segment 0 missing; header lost, segment may not decode');

  const mp4 = path.join(outDir, `segment-${seg}.mp4`);
  let vf = 'format=yuv420p';
  if (target) vf = `scale=${target.w}:${target.h}:force_original_aspect_ratio=decrease,pad=${target.w}:${target.h}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`;
  try {
    run('ffmpeg', ['-y', '-v', 'error', '-fflags', '+genpts', '-i', raw, '-map', '0:v:0?', '-map', '0:a:0?',
      '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-r', '30',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '1', '-movflags', '+faststart', mp4]);
  } catch (e) { console.log(`  segment ${seg}: ffmpeg failed: ${e.stderr ? e.stderr.toString().slice(0, 500) : e.message}`); continue; }
  const p = probe(mp4);
  const v = p.streams.find((s) => s.codec_type === 'video');
  if (!target && v) target = { w: v.width + (v.width % 2), h: v.height + (v.height % 2) };
  console.log(`segment ${seg}: chunks ${list[0].seq}..${list[list.length - 1].seq} (${list.length}), ${Number(p.format.duration).toFixed(1)} s, ${v ? `${v.width}x${v.height}` : 'no video'}${slow.length ? `, chunk spacing >4.5s: ${slow.join('; ')}` : ''}`);
  parts.push(mp4);
}
if (!parts.length) { console.error('nothing exported'); process.exit(1); }

// 4. join
const final = path.join(outDir, `${sid}.mp4`);
if (parts.length === 1) fs.copyFileSync(parts[0], final);
else {
  const list = path.join(outDir, 'concat.txt');
  fs.writeFileSync(list, parts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', final]);
}
console.log(`\nexported: ${final} (${Number(probe(final).format.duration).toFixed(1)} s)`);
console.log(`raw originals per segment: ${outDir}/segment-*.webm`);
console.log('note: segments are joined back to back; wall-clock gaps between segments are listed above, not inserted as black video.');
