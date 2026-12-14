#!/usr/bin/env node
// Measures a final video and pulls out every moment worth looking at. Measured, not judged: the strips it
// writes still have to be opened and looked at.
//
// Usage: node frame-check.mjs final.mp4 [--cuts cuts.json] [--out final-check] [--w 1920 --h 1080 --fps 30]
//        [--min 30 --max 75] [--lufs -20] [--jump 0.3]
// Checks: resolution, fps, duration, an audio stream and its loudness, black frames, frozen stretches
// (0.5 s or longer), and sudden jumps (a frame that differs from the last far more than its neighbours do:
// pops, hard cuts where a dissolve was planned, a camera passing through geometry).
// Writes into --out: report.txt, contact.jpg (one frame every 2.5 s), and a strip of 6 frames around every
// flagged moment and over the end of every scene in cuts.json (the last second is where camera paths
// most often run into geometry). Exit code 1 when a check fails.
// Needs ffmpeg and ffprobe on PATH.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const file = argv.find((a, i) => !a.startsWith('--') && !(argv[i - 1] || '').startsWith('--'));
const args = Object.fromEntries(argv.reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));
if (!file || !fs.existsSync(file)) { console.error('usage: node frame-check.mjs final.mp4 [--cuts cuts.json] [--out dir]'); process.exit(2); }
const out = path.resolve(String(args.out || path.join(path.dirname(file), 'final-check')));
fs.mkdirSync(out, { recursive: true });
const want = { w: +(args.w || 1920), h: +(args.h || 1080), fps: +(args.fps || 30), min: +(args.min || 30), max: +(args.max || 75), lufs: +(args.lufs ?? -20) };
const JUMP = +(args.jump || 0.3);

const lines = [], fails = [], moments = [];
const ok = (cond, msg) => { lines.push(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) fails.push(msg); };
const note = (msg) => lines.push(`NOTE  ${msg}`);
const ff = (a) => spawnSync('ffmpeg', ['-hide_banner', '-nostats', ...a], { encoding: 'utf8', maxBuffer: 1 << 28 }).stderr;

// ---- file facts
const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate:format=duration', '-of', 'json', file], { encoding: 'utf8' }));
const v = probe.streams.find((s) => s.codec_type === 'video'), a = probe.streams.find((s) => s.codec_type === 'audio');
const dur = +probe.format.duration;
const [fn, fd] = v.r_frame_rate.split('/').map(Number), fps = fn / (fd || 1);
ok(v.width === want.w && v.height === want.h, `resolution ${v.width}x${v.height} (want ${want.w}x${want.h})`);
ok(Math.abs(fps - want.fps) < 0.01, `frame rate ${fps.toFixed(2)} (want ${want.fps})`);
ok(dur >= want.min && dur <= want.max, `duration ${dur.toFixed(2)} s (want ${want.min} to ${want.max})`);
ok(!!a, `audio stream ${a ? a.codec_name : 'missing'}`);
if (a) {
  const m = ff(['-i', file, '-af', 'ebur128', '-f', 'null', '-']).match(/Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/);
  if (m) ok(Math.abs(+m[1] - want.lufs) <= 2, `loudness ${m[1]} LUFS (want ${want.lufs} +/- 2)`);
  else note('loudness not measured');
}

// ---- black frames (the planned fade out at the very end is allowed)
for (const m of ff(['-i', file, '-vf', 'blackdetect=d=0.1:pix_th=0.06', '-an', '-f', 'null', '-']).matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)) {
  const s = +m[1], e = +m[2];
  if (s > dur - 1.5) { note(`black ${s.toFixed(2)} to ${e.toFixed(2)} s, the end fade`); continue; }
  ok(false, `black frames ${s.toFixed(2)} to ${e.toFixed(2)} s`); moments.push({ t: s, why: 'black' });
}

// ---- frozen stretches
for (const m of ff(['-i', file, '-vf', 'freezedetect=n=0.002:d=0.5', '-an', '-f', 'null', '-']).matchAll(/freeze_start: ([\d.]+)[\s\S]*?freeze_end: ([\d.]+)/g)) {
  ok(false, `frozen ${(+m[1]).toFixed(2)} to ${(+m[2]).toFixed(2)} s`); moments.push({ t: +m[1], why: 'frozen' });
}

// ---- sudden jumps: per-frame scene score, flagged when far above its local median
const scores = [];
for (const m of ff(['-i', file, '-vf', "scale=480:-1,select='gte(scene,0)',metadata=print:key=lavfi.scene_score", '-an', '-f', 'null', '-']).matchAll(/pts_time:([\d.]+)[\s\S]*?lavfi\.scene_score=([\d.]+)/g)) scores.push({ t: +m[1], s: +m[2] });
let jumps = 0;
for (let i = 0; i < scores.length; i++) {
  const win = scores.slice(Math.max(0, i - 15), i + 16).map((x) => x.s).sort((p, q) => p - q);
  const med = win[win.length >> 1];
  if (scores[i].s > JUMP && scores[i].s > 6 * med) { jumps++; moments.push({ t: scores[i].t, why: `jump ${scores[i].s.toFixed(2)} (local median ${med.toFixed(3)})` }); }
}
ok(jumps === 0, `sudden jumps: ${jumps} (score above ${JUMP} and 6x its neighbours)`);

// ---- scene ends from cuts.json
if (args.cuts && fs.existsSync(String(args.cuts))) {
  const cuts = JSON.parse(fs.readFileSync(String(args.cuts), 'utf8'));
  cuts.scenes.forEach((c, i) => {
    const next = cuts.scenes[i + 1], end = next ? next.start : cuts.duration - 1.2;
    moments.push({ t: Math.max(0, end - 0.9), why: `end of ${c.scene}`, scene: true });
  });
} else note('no cuts.json: scene ends not extracted, look at the last second of every scene by hand');

// ---- strips and contact sheet
const step = 1 / fps;
moments.sort((p, q) => p.t - q.t).forEach((m, i) => {
  const name = `${String(i + 1).padStart(2, '0')}-${m.t.toFixed(2)}s-${m.why.split(' ')[0]}${m.scene ? '-' + m.why.split(' ').pop() : ''}.jpg`;
  const span = m.scene ? 1.5 : 6 * step;                    // a scene end: its last 0.9 s and the first 0.6 s of the dissolve
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', Math.max(0, m.t - (m.scene ? 0 : 2 * step)).toFixed(3), '-i', file, '-t', span.toFixed(3),
    '-vf', `fps=${(6 / span).toFixed(3)},scale=640:-1,tile=6x1`, '-frames:v', '1', '-q:v', '3', path.join(out, name)]);
  m.file = name;
});
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-vf', 'fps=1/2.5,scale=480:-1,tile=6x5', '-frames:v', '1', '-q:v', '3', path.join(out, 'contact.jpg')]);

lines.push('', 'Look at each strip (6 frames, left to right):');
for (const m of moments) lines.push(`  ${m.file}  ${m.t.toFixed(2)} s  ${m.why}`);
lines.push('', fails.length ? `${fails.length} check(s) failed` : 'all measured checks passed (the strips still need eyes)');
fs.writeFileSync(path.join(out, 'report.txt'), lines.join('\n') + '\n');
console.log(lines.join('\n'));
console.log(`\nwrote ${out}`);
process.exit(fails.length ? 1 : 0);
