'use strict';
// Session export shared by export.js (CLI) and the viewer (server).
// verify every chunk's SHA-256 against manifest.json -> concatenate each recorder segment's chunks
// (byte-exact originals) -> transcode each segment to H.264/AAC -> join into one MP4 (M4A if no video).
// Runs ffmpeg asynchronously so the server stays responsive.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const S = require('./store');

function run(bin, args, { lowPriority } = {}) {
  const [cmd, argv] = lowPriority ? ['nice', ['-n', '15', bin, ...args]] : [bin, args];
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(Object.assign(new Error(`${bin} exited ${code}: ${err.slice(0, 500)}`), { stderr: err }))));
  });
}
const probe = async (f) => JSON.parse(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', f]));

async function exportSession(sid, outDir, { log = () => {}, lowPriority = false, threads } = {}) {
  if (!S.SESSION_RE.test(sid)) throw new Error('bad session id');
  const dir = path.join(S.DATA_DIR, sid);
  const manifest = S.readJson(path.join(dir, 'manifest.json'), null);
  if (!manifest || !manifest.chunks.length) throw Object.assign(new Error(`no chunks for ${sid}`), { code: 'NOCHUNKS' });
  await fsp.mkdir(outDir, { recursive: true });
  const ff = (args) => run('ffmpeg', threads ? ['-threads', String(threads), ...args] : args, { lowPriority });
  const report = { sessionId: sid, chunks: 0, verified: 0, badHashes: [], missingSeqs: [], segments: [], gapsBetweenSegmentsSec: [] };

  const chunks = [...manifest.chunks].sort((a, b) => a.seq - b.seq);
  report.chunks = chunks.length;

  // 1. integrity
  for (const c of chunks) {
    const h = S.sha256(await fsp.readFile(path.join(dir, c.file)));
    if (h === c.sha256) report.verified++;
    else { report.badHashes.push(c.seq); log(`HASH MISMATCH seq ${c.seq} (${c.file})`); }
  }
  log(`integrity: ${report.verified}/${chunks.length} chunks match manifest SHA-256`);

  // 2. gaps
  const max = chunks[chunks.length - 1].seq;
  const have = new Set(chunks.map((c) => c.seq));
  for (let i = 0; i <= max; i++) if (!have.has(i)) report.missingSeqs.push(i);
  log(report.missingSeqs.length ? `MISSING seq numbers: ${report.missingSeqs.join(', ')}` : `seq 0..${max}: none missing`);

  const segs = new Map();
  for (const c of chunks) { if (!segs.has(c.segment)) segs.set(c.segment, []); segs.get(c.segment).push(c); }

  // 3. per segment: raw concat (byte-exact originals), then probe
  const segList = [];
  let prevEnd = null;
  for (const [seg, list] of [...segs.entries()].sort((a, b) => a[0] - b[0])) {
    const ext = path.extname(list[0].file);
    const raw = path.join(outDir, `segment-${seg}${ext}`);
    await fsp.writeFile(raw, Buffer.concat(await Promise.all(list.map((c) => fsp.readFile(path.join(dir, c.file))))));
    const t0 = list[0].clientTime, t1 = list[list.length - 1].clientTime;
    if (prevEnd && t0) {
      const gap = +((t0 - prevEnd) / 1000).toFixed(1);
      report.gapsBetweenSegmentsSec.push({ beforeSegment: seg, seconds: gap });
      log(`  wall-clock gap before segment ${seg}: ~${gap} s (between last chunk of previous segment and first of this one)`);
    }
    prevEnd = t1;
    let hasVideo = false;
    try { hasVideo = (await probe(raw)).streams.some((st) => st.codec_type === 'video'); } catch (_) {}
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
    if (seg === 0 && list[0].seq !== 0) log('  WARNING: first chunk of segment 0 missing; header lost, segment may not decode');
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
    try { await ff(args); } catch (e) { log(`  segment ${seg}: ffmpeg failed: ${e.message}`); report.segments.push({ segment: seg, error: 'ffmpeg failed' }); continue; }
    const p = await probe(out);
    const v = p.streams.find((st) => st.codec_type === 'video');
    if (!target && v) target = { w: v.width + (v.width % 2), h: v.height + (v.height % 2) };
    const info = { segment: seg, firstSeq: list[0].seq, lastSeq: list[list.length - 1].seq, chunks: list.length, durationSec: +Number(p.format.duration).toFixed(1), video: hasVideo ? `${v.width}x${v.height}` : null, audioOnly: !hasVideo, slowChunks: slow };
    report.segments.push(info);
    log(`segment ${seg}: chunks ${info.firstSeq}..${info.lastSeq} (${info.chunks}), ${info.durationSec} s, ${hasVideo ? info.video : (anyVideo ? 'AUDIO ONLY (black video added)' : 'AUDIO ONLY')}${slow.length ? `, chunk spacing >4.5s: ${slow.join('; ')}` : ''}`);
    parts.push({ seg, out });
  }
  if (!parts.length) throw new Error('nothing exported');
  parts.sort((a, b) => a.seg - b.seg);
  report.segments.sort((a, b) => a.segment - b.segment);

  // 5. join in segment order
  const final = path.join(outDir, `${sid}.${anyVideo ? 'mp4' : 'm4a'}`);
  if (parts.length === 1) await fsp.copyFile(parts[0].out, final);
  else {
    const listFile = path.join(outDir, 'concat.txt');
    await fsp.writeFile(listFile, parts.map((x) => `file '${x.out.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    await ff(['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', final]);
  }
  report.file = path.basename(final);
  report.kind = anyVideo ? 'video' : 'audio';
  report.durationSec = +Number((await probe(final)).format.duration).toFixed(1);
  log(`\nexported: ${final} (${report.durationSec} s)`);
  return { final, report };
}

module.exports = { exportSession };
