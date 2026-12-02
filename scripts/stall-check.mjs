#!/usr/bin/env node
// Stall check on a heavy project: a 3 min video with sound cut into 4 chapter items, a voice-over, music, 13 scenes
// with a clip each. Opens the storyboard, then the edit view and plays. Reports:
//   - how long a tiny request takes from the page while it loads (it shares the browser's 6 connections per host
//     with thumbnails, clips and media — when they are all held, everything waits)
//   - how long the server takes to answer from outside the browser (event loop free or blocked)
//   - previews mounted, and whether video, voice-over and music actually play
// Run: npm run build:web && node scripts/stall-check.mjs [video.mp4]   (no argument: a test video is generated)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const ROOT = process.cwd(); const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
const PORT = 4890 + Math.floor(Math.random() * 9); const BASE = `http://127.0.0.1:${PORT}`;
const proj = path.join(tmp, 'p', 'heavy');
const entry = ['--import', 'tsx', 'server/index.ts', proj];
const s = spawn(process.execPath, entry, { cwd: ROOT, env: { ...process.env, STUDIO_PORT: String(PORT), STUDIO_HOME: path.join(tmp, 'h'), STUDIO_PROJECTS: path.join(tmp, 'p') }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; s.stdout.on('data', (d) => (log += d)); s.stderr.on('data', (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (m, u, b) => { const r = await fetch(BASE + u, { method: m, headers: b ? { 'content-type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined }); const j = await r.json().catch(() => null); if (!r.ok) throw new Error(m + ' ' + u + ' ' + r.status + ' ' + JSON.stringify(j)); return j; };
for (let i = 0; i < 120; i++) { try { const j = await (await fetch(BASE + '/api/state')).json(); if (j.project) break; } catch {} await sleep(250); }
if (process.argv[2]) fs.copyFileSync(process.argv[2], path.join(proj, 'media', 'chapter.mp4'));
else execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=180', '-f', 'lavfi', '-i', 'sine=f=440:d=180', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-c:a', 'aac', '-shortest', path.join(proj, 'media', 'chapter.mp4')]);
execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=f=220:d=180', '-c:a', 'aac', path.join(proj, 'media', 'vo.m4a')]);
for (let i = 0; i < 60; i++) { const st = await api('GET', '/api/state'); const m = st.media.find((x) => x.file === 'chapter.mp4'), a = st.media.find((x) => x.file === 'vo.m4a'); if (m?.duration && a?.duration) break; await sleep(500); }
await api('POST', '/api/items', { kind: 'media', ref: 'vo.m4a', track: 'a1', start: 0, duration: 180, in: 0 });
await api('POST', '/api/gallery/use', { origin: 'builtin', kind: 'music', id: 'pulse-120', place: { start: 0, duration: 60, track: 'm1' } }).catch((e) => console.log('music', e.message));
// 4 chapters of the same file on the video track, 13 scenes, a clip per scene
for (let c = 0; c < 4; c++) await api('POST', '/api/items', { kind: 'media', ref: 'chapter.mp4', track: 'v1', start: c * 45, duration: 45, in: c * 45 });
const gal = (await api('GET', '/api/gallery')).filter((g) => g.kind === 'clip' && g.origin === 'builtin' && !/3d|kit/.test(g.category || '') && !/3d/.test(g.id));
const scenes = [];
for (let k = 0; k < 13; k++) {
  const start = +(k * 180 / 13).toFixed(2), dur = +(180 / 13).toFixed(2);
  await api('POST', '/api/gallery/use', { origin: 'builtin', kind: 'clip', id: gal[k % gal.length].id, place: { start, duration: Math.min(5, dur), track: 'g1' } });
  scenes.push({ id: 's' + k, title: 'Scene ' + (k + 1), start, duration: dur, status: 'done' });
}
await api('PUT', '/api/script', { brief: 'x', stage: 'script', scenes });
const st = await api('GET', '/api/state');
console.log('items', st.project.items.length, 'scenes', scenes.length);
const { chromium } = await import(path.join(ROOT, 'node_modules/playwright-core/index.mjs'));
const b = await chromium.launch({ executablePath: process.env.STUDIO_CHROMIUM, args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
const p = await ctx.newPage();
await p.addInitScript(() => { try { localStorage.setItem('view', 'story'); localStorage.setItem('tlopen', '0'); } catch {} });
// server-side probe: own connections, so it measures whether the server's event loop answers
const srv = []; let srvOn = true;
(async () => { while (srvOn) { const t = performance.now(); await fetch(BASE + '/fonts/inter/files/inter-latin-400-normal.woff2').then((r) => r.arrayBuffer()).catch(() => {}); srv.push(Math.round(performance.now() - t)); await sleep(100); } })();
const t0 = Date.now();
await p.goto(`${BASE}/?p=${st.pid}`, { waitUntil: 'domcontentloaded' });
// probe: a tiny request from inside the page every 300 ms (same connection pool as the page's media / thumbnails)
const lat = [];
for (let i = 0; i < 60; i++) {
  const ms = await p.evaluate(async () => { const t = performance.now(); await fetch('/api/timing?probe=' + Math.random()).then((r) => r.text()); return performance.now() - t; }).catch(() => -1);
  lat.push(Math.round(ms));
  await sleep(300);
}
srvOn = false;
console.log('server (direct): max ms', Math.max(...srv), 'p50', srv.slice().sort((a, b) => a - b)[Math.floor(srv.length / 2)], 'n', srv.length);
const pending = await p.evaluate(() => performance.getEntriesByType('resource').filter((e) => e.responseEnd === 0).length);
console.log('storyboard: probe ms max', Math.max(...lat), 'p50', lat.slice().sort((a, b) => a - b)[30], 'first 10', lat.slice(0, 10).join(','));
console.log('storyboard: imgs', await p.evaluate(() => [document.querySelectorAll('.scene-card img').length, document.querySelectorAll('.scene-card').length]), 'iframes', await p.evaluate(() => document.querySelectorAll('iframe').length));
// edit view: play and check audio/video
await p.evaluate(() => { localStorage.setItem('view', 'edit'); });
await p.reload({ waitUntil: 'domcontentloaded' });
await p.waitForSelector('.player-frame', { timeout: 30000 });
await sleep(3000);
const mt0 = Date.now();
for (let i = 0; i < 60; i++) { const ok = await p.evaluate(() => document.querySelectorAll('audio').length >= 2); if (ok) break; await sleep(500); }
console.log('audio elements present after', Date.now() - mt0, 'ms');
await p.mouse.click(5, 450); await p.keyboard.press('Space');
const lat2 = [];
for (let i = 0; i < 20; i++) { lat2.push(Math.round(await p.evaluate(async () => { const t = performance.now(); await fetch('/api/timing?probe=' + Math.random()).then((r) => r.text()); return performance.now() - t; }))); await sleep(250); }
const media = await p.evaluate(() => [...document.querySelectorAll('video,audio')].map((m) => ({ tag: m.tagName, src: (m.currentSrc || '').split('/').pop().slice(0, 30), ready: m.readyState, paused: m.paused, t: +m.currentTime.toFixed(2), muted: m.muted, preload: m.preload })));
console.log('edit playing: probe ms max', Math.max(...lat2), 'media', JSON.stringify(media));
console.log('clock', await p.evaluate(() => document.querySelector('.transport .tc')?.textContent));
await b.close(); s.kill('SIGKILL');
fs.rmSync(tmp, { recursive: true, force: true });
if (process.env.LOG) console.log(log.slice(-3000));
process.exit(0);
