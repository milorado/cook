#!/usr/bin/env node
// Renders the final video of a browser build (three.js, WebGPU or WebGL) frame by frame in headless Chrome.
// Every frame averages K passes: the camera spread over the shutter (motion blur), plus whatever the page
// jitters per pass (sub-pixel offset for antialiasing, light inside its disc for soft shadows). Frames are
// written to disk and skipped on a restart, so a crash costs one frame. Scenes are joined with dissolves,
// with an offline soundtrack per scene if the page can render one.
//
// Usage:
//   node final-render.mjs --url http://localhost:5173/?final=1 --scenes scenes.mjs --out cook/final
//   options: --w 1920 --h 1080 --fps 30 --accum 12 --shutter 0.5 --xfade 1 --test 1 --only a,b --assemble-only
//            --spp 256   passed to frame() as `spp`, for a page that path-traces its final frames
//   --test N renders the first N seconds of every scene into <out>-test to check the pipeline.
// Needs: Node 18+, ffmpeg on PATH, playwright-core (npm i -D playwright-core) and Google Chrome.
//
// The page must expose window.cook:
//   ready: Promise                     resolves when the scene is loaded
//   begin(w, h)                        stop the realtime loop, size the canvas to exactly w x h
//   frame({ cams, fov, time, dt, scene }) -> Promise<string> | string
//        cams: K camera states [{ pos: [x,y,z], target: [x,y,z] }] spread over the shutter, middle one at index K>>1.
//        Step the simulation once to `time`, render one pass per cam (add sub-pixel jitter per pass),
//        average the passes, return a JPEG or PNG data URL.
//        spp (only with --spp): samples per pixel for a path-traced page (three-gpu-pathtracer). Such a page
//        renders the middle cam progressively to spp samples per frame; spread the samples over the cams
//        for motion blur if it can. Pages that do not path-trace ignore it.
//   end()                              resume the realtime loop
//   sound(samples, seconds, scene)     optional -> Promise<base64 of 16-bit little-endian stereo PCM at 44.1 kHz>
//        samples: listener states every 0.05 s, { pos, target }. Render the soundscape offline (OfflineAudioContext).
//
// scenes.mjs exports SCENES: [{ name, secs, fov, keys: [[x, y, z, tx, ty, tz], ...], query?, transition?, xfade?, t0? }]
//   keys are camera positions and look-at targets along a Catmull-Rom path, eased at both ends.
//   query: extra URL parameters for this scene (for example "tod=dusk"); the page is reloaded per scene.
//   transition: an ffmpeg xfade transition name for the join into this scene (default fade).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
  return acc;
}, []));
if (!args.url || !args.scenes) { console.error('usage: node final-render.mjs --url <page> --scenes <scenes.mjs> [--out cook/final]'); process.exit(2); }
const W = +(args.w || 1920), H = +(args.h || 1080), FPS = +(args.fps || 30);
const K = Math.max(1, +(args.accum || 12)), SHUTTER = +(args.shutter ?? 0.5), XF = +(args.xfade ?? 1);
const TEST = args.test ? +args.test : 0;
const root = path.resolve(String(args.out || 'cook/final') + (TEST ? '-test' : ''));
const only = args.only ? String(args.only).split(',') : null;
const { SCENES } = await import(pathToFileURL(path.resolve(String(args.scenes))).href);
const scenes = SCENES.filter((s) => !only || only.includes(s.name));
if (!scenes.length) { console.error('no scenes'); process.exit(2); }

// ------------------------------------------------------------------ camera path
const cr = (p0, p1, p2, p3, t) => 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
const ease = (u) => u * u * (3 - 2 * u) * 0.35 + u * 0.65;   // mostly even speed, soft ends
function camAt(keys, u) {
  u = ease(Math.min(1, Math.max(0, u)));
  const n = keys.length - 1, f = Math.min(u * n, n - 1e-6), i = Math.floor(f), t = f - i;
  const K_ = (j) => keys[Math.max(0, Math.min(n, j))];
  const v = (o) => [0, 1, 2].map((c) => cr(K_(i - 1)[o + c], K_(i)[o + c], K_(i + 1)[o + c], K_(i + 2)[o + c], t));
  return { pos: v(0), target: v(3) };
}
const secsOf = (s) => (TEST ? Math.min(TEST, s.secs) : s.secs);

function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(44100, 24);
  h.writeUInt32LE(44100 * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// ------------------------------------------------------------------ render
async function render() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
  const errs = [];
  try {
    for (const s of scenes) {
      const secs = secsOf(s), N = Math.round(secs * FPS), fullN = Math.round(s.secs * FPS);
      const dir = path.join(root, 'frames', s.name);
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(root, 'scenes'), { recursive: true });
      const fname = (i) => path.join(dir, String(i).padStart(5, '0') + '.jpg');
      const wavPath = path.join(root, 'scenes', s.name + '.wav');
      const todo = [...Array(N).keys()].filter((i) => !fs.existsSync(fname(i)));
      if (!todo.length && (fs.existsSync(wavPath) || fs.existsSync(wavPath + '.none'))) { console.log(`${s.name}: on disk`); continue; }

      const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
      page.on('console', (m) => { if (m.type() === 'error') errs.push(`${s.name}: ${m.text().slice(0, 300)}`); });
      page.on('pageerror', (e) => errs.push(`${s.name}: ${e.message}`));
      const url = new URL(String(args.url));
      if (s.query) for (const [a, b] of new URLSearchParams(s.query)) url.searchParams.set(a, b);
      await page.goto(url.href, { waitUntil: 'load' });
      await page.evaluate(() => window.cook.ready);
      await page.evaluate(([w, h]) => window.cook.begin(w, h), [W, H]);
      const t0 = Date.now();
      for (const [n, i] of todo.entries()) {
        const cams = [];
        for (let j = 0; j < K; j++) cams.push(camAt(s.keys, (i + ((j + 0.5) / K - 0.5) * SHUTTER) / Math.max(1, fullN - 1)));
        const data = await page.evaluate((o) => window.cook.frame(o), { cams, fov: s.fov, time: (s.t0 ?? 0) + i / FPS, dt: 1 / FPS, scene: s.name, ...(args.spp ? { spp: +args.spp } : {}) });
        fs.writeFileSync(fname(i), Buffer.from(data.split(',')[1], 'base64'));
        if ((n + 1) % 30 === 0) {
          const spf = (Date.now() - t0) / 1000 / (n + 1);
          console.log(`${s.name}: ${n + 1}/${todo.length}, ${spf.toFixed(2)} s/frame, about ${Math.round((spf * (todo.length - n - 1)) / 60)} min left in this scene`);
        }
      }
      if (todo.length) console.log(`${s.name}: ${todo.length} frames, ${((Date.now() - t0) / 1000 / todo.length).toFixed(2)} s/frame`);
      await page.evaluate(() => window.cook.end());

      const hasSound = await page.evaluate(() => typeof window.cook.sound === 'function');
      if (hasSound) {
        const asecs = secs + XF, samples = [];
        for (let t = 0; t < asecs + 0.05; t += 0.05) samples.push(camAt(s.keys, (Math.min(t, s.secs) * FPS) / Math.max(1, fullN - 1)));
        const b64 = await page.evaluate(([sm, sec, name]) => window.cook.sound(sm, sec, name), [samples, asecs, s.name]);
        fs.writeFileSync(wavPath, wav(Buffer.from(b64, 'base64')));
      } else fs.writeFileSync(wavPath + '.none', '');
      await page.close();
    }
  } finally { await browser.close(); }
  if (errs.length) console.log('page errors:\n' + [...new Set(errs)].slice(0, 12).join('\n'));
  return errs.length;
}

// ------------------------------------------------------------------ assemble
function assemble() {
  const parts = scenes.map((s) => {
    const secs = secsOf(s), N = Math.round(secs * FPS), dir = path.join(root, 'frames', s.name);
    const have = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).length : 0;
    if (have < N) { console.error(`${s.name}: ${have} of ${N} frames, render first`); process.exit(1); }
    const mp4 = path.join(root, 'scenes', s.name + '.mp4');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(dir, '%05d.jpg'), '-frames:v', String(N), '-c:v', 'libx264', '-preset', 'slow', '-crf', '10', '-pix_fmt', 'yuv420p', mp4]);
    const w = path.join(root, 'scenes', s.name + '.wav');
    return { s, secs, mp4, wav: fs.existsSync(w) ? w : null };
  });
  const sound = parts.every((p) => p.wav);
  const n = parts.length, xf = (i) => Math.min(parts[i].s.xfade ?? XF, parts[i].secs / 2, parts[i - 1].secs / 2);
  const inputs = parts.flatMap((p) => ['-i', p.mp4]).concat(sound ? parts.flatMap((p) => ['-i', p.wav]) : []);
  const vf = [], af = [], cuts = [{ scene: parts[0].s.name, start: 0 }];
  let v = '[0:v]', a = '[a0]', t = parts[0].secs;
  if (sound) parts.forEach((p, i) => af.push(`[${n + i}:a]atrim=0:${p.secs.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`));
  for (let i = 1; i < n; i++) {
    const d = xf(i);
    vf.push(`${v}[${i}:v]xfade=transition=${parts[i].s.transition || 'fade'}:duration=${d}:offset=${(t - d).toFixed(3)}[v${i}]`);
    if (sound) af.push(`${a}[a${i}]acrossfade=d=${d}:c1=qsin:c2=qsin[x${i}]`);
    cuts.push({ scene: parts[i].s.name, start: +(t - d).toFixed(3), joinEnds: +t.toFixed(3) });
    v = `[v${i}]`; a = `[x${i}]`; t += parts[i].secs - d;
  }
  const total = t, fadeOut = Math.min(1.2, total / 4);
  vf.push(`${v}fade=t=out:st=${(total - fadeOut).toFixed(3)}:d=${fadeOut},format=yuv420p[vout]`);
  if (sound) af.push(`${a}afade=t=in:d=0.4,afade=t=out:st=${(total - fadeOut).toFixed(3)}:d=${fadeOut},loudnorm=I=-20:TP=-1.5:LRA=11,aresample=48000[aout]`);
  const out = path.join(root, 'final.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', [...vf, ...af].join(';'), '-map', '[vout]', ...(sound ? ['-map', '[aout]', '-c:a', 'aac', '-b:a', '320k'] : []),
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-r', String(FPS), '-movflags', '+faststart', '-t', total.toFixed(3), out]);
  fs.writeFileSync(path.join(root, 'cuts.json'), JSON.stringify({ fps: FPS, duration: +total.toFixed(3), scenes: cuts }, null, 2));
  console.log(`wrote ${out} (${total.toFixed(2)} s${sound ? '' : ', no sound: the page has no cook.sound'}) and cuts.json`);
}

const bad = args['assemble-only'] ? 0 : await render();
assemble();
process.exit(bad ? 1 : 0);
