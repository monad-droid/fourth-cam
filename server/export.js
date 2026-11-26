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

// 3. per segment: raw concat (byte-exact originals), then probe
const segList = [];
let prevEnd = null;
for (const [seg, list] of [...segs.entries()].sort((a, b) => a[0] - b[0])) {
  const ext = path.extname(list[0].file);
  const raw = path.join(outDir, `segment-${seg}${ext}`);
  fs.writeFileSync(raw, Buffer.concat(list.map((c) => fs.readFileSync(path.join(dir, c.file)))));
  const t0 = list[0].clientTime, t1 = list[list.length - 1].clientTime;
  if (prevEnd && t0) console.log(`  wall-clock gap before segment ${seg}: ~${((t0 - prevEnd) / 1000).toFixed(1)} s (between last chunk of previous segment and first of this one)`);
  prevEnd = t1;
  let hasVideo = false;
  try { hasVideo = probe(raw).streams.some((st) => st.codec_type === 'video'); } catch (_) {}
  segList.push({ seg, list, raw, hasVideo });
}
const anyVideo = segList.some((x) => x.hasVideo);

// 4. encode: video segments -> MP4; audio-only segments get black video if any segment has video
// (so the joined MP4 covers the whole timeline), otherwise everything is audio -> M4A.
const parts = [];
let target = null;
for (const x of segList.filter((y) => y.hasVideo).concat(segList.filter((y) => !y.hasVideo))) {
  const { seg, list, raw, hasVideo } = x;
  const slow = [];
  for (let i = 1; i < list.length; i++) if (list[i].clientTime && list[i - 1].clientTime && list[i].clientTime - list[i - 1].clientTime > 4500) slow.push(`${list[i - 1].seq}->${list[i].seq} ${((list[i].clientTime - list[i - 1].clientTime) / 1000).toFixed(1)}s`);
  if (seg === 0 && list[0].seq !== 0) console.log('  WARNING: first chunk of segment 0 missing; header lost, segment may not decode');
  const out = path.join(outDir, `segment-${seg}.${anyVideo ? 'mp4' : 'm4a'}`);
  const audioArgs = ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '1'];
  let args;
  if (hasVideo) {
    let vf = 'format=yuv420p';
    if (target) vf = `scale=${target.w}:${target.h}:force_original_aspect_ratio=decrease,pad=${target.w}:${target.h}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`;
    args = ['-y', '-v', 'error', '-fflags', '+genpts', '-i', raw, '-map', '0:v:0', '-map', '0:a:0?', '-vf', vf,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-r', '30', ...audioArgs, '-movflags', '+faststart', out];
  } else if (anyVideo) {
    args = ['-y', '-v', 'error', '-fflags', '+genpts', '-i', raw, '-f', 'lavfi', '-i', `color=c=black:s=${target.w}x${target.h}:r=30`,
      '-map', '1:v', '-map', '0:a:0', '-shortest', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', ...audioArgs, '-movflags', '+faststart', out];
  } else {
    args = ['-y', '-v', 'error', '-fflags', '+genpts', '-i', raw, '-map', '0:a:0', ...audioArgs, '-movflags', '+faststart', out];
  }
  try { run('ffmpeg', args); } catch (e) { console.log(`  segment ${seg}: ffmpeg failed: ${e.stderr ? e.stderr.toString().slice(0, 500) : e.message}`); continue; }
  const p = probe(out);
  const v = p.streams.find((st) => st.codec_type === 'video');
  if (!target && v) target = { w: v.width + (v.width % 2), h: v.height + (v.height % 2) };
  console.log(`segment ${seg}: chunks ${list[0].seq}..${list[list.length - 1].seq} (${list.length}), ${Number(p.format.duration).toFixed(1)} s, ${hasVideo ? `${v.width}x${v.height}` : (anyVideo ? 'AUDIO ONLY (black video added)' : 'AUDIO ONLY')}${slow.length ? `, chunk spacing >4.5s: ${slow.join('; ')}` : ''}`);
  parts.push({ seg, out });
}
if (!parts.length) { console.error('nothing exported'); process.exit(1); }
parts.sort((a, b) => a.seg - b.seg);

// 5. join in segment order
const final = path.join(outDir, `${sid}.${anyVideo ? 'mp4' : 'm4a'}`);
if (parts.length === 1) fs.copyFileSync(parts[0].out, final);
else {
  const listFile = path.join(outDir, 'concat.txt');
  fs.writeFileSync(listFile, parts.map((x) => `file '${x.out.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', final]);
}
console.log(`\nexported: ${final} (${Number(probe(final).format.duration).toFixed(1)} s)`);
console.log(`raw originals per segment: ${outDir}/segment-*.webm`);
console.log('note: segments are joined back to back; wall-clock gaps between segments are listed above, not inserted as black video.');
