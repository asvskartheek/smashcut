#!/usr/bin/env node
// Resource benchmark: boots the editor in a temp sandbox (fresh home + demo project) and measures
//   - time to ready, HTTP latency and payload size of the hot endpoints
//   - CPU seconds, peak / average resident memory, threads and processes of the whole process tree
//     (server + render browser + its GPU/renderer processes + ffmpeg) while idle and while the UI is open
//   - the editor page in a browser: JS heap, DOM nodes, iframes, <video> elements, CPU of the page while playing
// Run: node scripts/bench.mjs [--seconds 60] [--after 75] [--dist] [--json out.json]   (needs `npm run build`: web UI, and dist/server for --dist)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const IDLE = Number(arg('--seconds', 60));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smashcut-bench-'));
const PORT = 4900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLK = Number(execFileSync('getconf', ['CLK_TCK']).toString()) || 100;

// ---------- process tree sampling (ps: works on Linux and macOS) ----------
function tree(rootPid) {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,comm=']).toString().trim().split('\n');
  const rows = out.map((l) => { const m = l.trim().split(/\s+/); return { pid: +m[0], ppid: +m[1], rss: +m[2] * 1024, time: m[3], comm: m.slice(4).join(' ') }; });
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const res = [];
  const walk = (pid) => { for (const c of kids.get(pid) || []) { res.push(c); walk(c.pid); } };
  const self = rows.find((r) => r.pid === rootPid);
  if (self) res.push(self);
  walk(rootPid);
  return res;
}
const cpuSec = (t) => { // [[dd-]hh:]mm:ss[.cc]
  let d = 0; let s = t;
  if (s.includes('-')) { const [a, b] = s.split('-'); d = +a; s = b; }
  const p = s.split(':').map(Number);
  while (p.length < 3) p.unshift(0);
  return d * 86400 + p[0] * 3600 + p[1] * 60 + p[2];
};
function threads(pid) {
  try { return fs.readdirSync(`/proc/${pid}/task`).length; } catch {}
  try { return execFileSync('ps', ['-M', '-p', String(pid)]).toString().trim().split('\n').length - 1; } catch { return 0; }
}
function cpuOf(pid) { // precise on Linux
  try { const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (+f[11] + +f[12]) / CLK; } catch { return null; }
}
const seen = new Map(); // pid -> last cpu seconds (processes that exit keep their last value)
function sample(rootPid) {
  const ps = tree(rootPid);
  let rss = 0, thr = 0;
  const byKind = {};
  for (const p of ps) {
    rss += p.rss; thr += threads(p.pid);
    const c = cpuOf(p.pid) ?? cpuSec(p.time);
    seen.set(p.pid, { cpu: c, comm: p.comm });
    const kind = kindOf(p.comm);
    byKind[kind] = (byKind[kind] || 0) + p.rss;
  }
  return { rss, threads: thr, procs: ps.length, byKind };
}
const totalCpu = () => [...seen.values()].reduce((n, v) => n + v.cpu, 0);
const kindOf = (comm) => /chrom|headless/i.test(comm) ? 'browser' : /ffmpeg|ffprobe/.test(comm) ? 'ffmpeg' : /node|tsx/.test(comm) ? 'node' : /claude|codex/.test(comm) ? 'agent' : comm.split('/').pop();
const cpuByKind = (base) => { const m = {}; for (const [pid, v] of seen) { const k = kindOf(v.comm); m[k] = +((m[k] || 0) + v.cpu - (base.get(pid) || 0)).toFixed(2); } return m; };

class Window {
  constructor(name) { this.name = name; this.samples = []; this.cpu0 = totalCpu(); this.base = new Map([...seen].map(([p, v]) => [p, v.cpu])); this.t0 = Date.now(); }
  add(s) { this.samples.push(s); }
  end() {
    const s = this.samples, secs = (Date.now() - this.t0) / 1000;
    const cpu = totalCpu() - this.cpu0;
    return {
      window: this.name, seconds: +secs.toFixed(1),
      cpuSeconds: +cpu.toFixed(2), avgCores: +(cpu / secs).toFixed(3),
      peakRssMB: Math.round(Math.max(...s.map((x) => x.rss)) / 2 ** 20), avgRssMB: Math.round(s.reduce((n, x) => n + x.rss, 0) / s.length / 2 ** 20),
      peakThreads: Math.max(...s.map((x) => x.threads)), peakProcs: Math.max(...s.map((x) => x.procs)),
      cpuByKind: cpuByKind(this.base),
      peakRssByKindMB: Object.fromEntries(Object.entries(s.reduce((m, x) => { for (const [k, v] of Object.entries(x.byKind)) m[k] = Math.max(m[k] || 0, v); return m; }, {})).map(([k, v]) => [k, Math.round(v / 2 ** 20)])),
    };
  }
}

async function timed(url, n = 15) {
  const ts = []; let bytes = 0;
  for (let i = 0; i < n; i++) { const t = performance.now(); const r = await fetch(BASE + url); const b = await r.arrayBuffer(); ts.push(performance.now() - t); bytes = b.byteLength; }
  ts.sort((a, b) => a - b);
  return { url, p50ms: +ts[Math.floor(n / 2)].toFixed(1), p95ms: +ts[Math.floor(n * 0.95)].toFixed(1), kB: Math.round(bytes / 1024) };
}

// ---------- run ----------
const t0 = Date.now();
// no project argument: the editor creates its demo project (a 20 s timeline with clips, a video and music)
// --dist: the prebuilt bundle users run (npx smashcut-studio); default: the TypeScript sources through tsx
const entry = process.argv.includes('--dist') ? [path.join(ROOT, 'dist/server/index.js')] : ['--import', 'tsx', path.join(ROOT, 'server/index.ts')];
const server = spawn(process.execPath, entry, {
  cwd: ROOT, env: { ...process.env, STUDIO_PORT: String(PORT), STUDIO_HOME: path.join(tmp, 'home'), STUDIO_PROJECTS: path.join(tmp, 'projects') }, stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => (log += d)); server.stderr.on('data', (d) => (log += d));
const result = { node: process.version, platform: `${process.platform} ${os.arch()}`, cpus: os.cpus().length };
let sampler;
try {
  const w0 = new Window('boot');
  sampler = setInterval(() => { try { const s = sample(server.pid); for (const w of active) w.add(s); } catch {} }, 500);
  var active = [w0];
  for (let i = 0; i < 240; i++) { try { const j = await (await fetch(BASE + '/api/state')).json(); if (j.project) break; } catch {} await sleep(250); }
  result.readyMs = Date.now() - t0;
  await sleep(500);
  result.boot = w0.end();

  // idle: nobody looking — the editor should cost (almost) nothing
  const wi = new Window('idle'); active = [wi];
  await sleep(IDLE * 1000);
  result.idle = wi.end();

  result.http = [];
  for (const u of ['/api/state', '/api/gallery', '/api/inspiration', '/api/timing', '/api/script']) result.http.push(await timed(u));
  const lists = await fetch(BASE + '/api/lists'); if (lists.ok) result.http.push(await timed('/api/lists'));

  // the editor open in a browser (the user's view): page cost + server cost while it plays the timeline
  const { chromium } = await import('playwright-core');
  const exe = process.env.STUDIO_CHROMIUM;
  const browser = await chromium.launch({ executablePath: exe, args: ['--enable-precise-memory-info'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Performance.enable');
  const st = await (await fetch(BASE + '/api/state')).json();
  result.demoItems = st.project.items.length;
  await page.addInitScript(() => { try { localStorage.setItem('view', 'edit'); localStorage.setItem('tlopen', '1'); } catch {} });
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));

  // home screen (first thing a user sees): composer + inspiration strip
  const wh = new Window('home'); active = [wh];
  const th = Date.now();
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.waitForSelector('.hero-insp, textarea', { timeout: 30000 }).catch(() => {});
  result.homeLoadMs = Date.now() - th;
  await sleep(15000);
  result.home = { ...wh.end(), videos: await page.evaluate(() => document.querySelectorAll('video').length) };

  // the editor on the demo project, edit view, idle then playing
  const wu = new Window('editor'); active = [wu];
  const tl = Date.now();
  await page.goto(`${BASE}/?p=${st.pid}`, { waitUntil: 'load' });
  await page.waitForSelector('.player-frame', { timeout: 30000 }).catch(() => {});
  result.editorLoadMs = Date.now() - tl;
  await sleep(8000);
  const m0 = await metrics();
  const dom = await page.evaluate(() => ({ iframes: document.querySelectorAll('iframe').length, videos: document.querySelectorAll('video').length, nodes: document.getElementsByTagName('*').length }));
  await page.mouse.click(5, 450); // focus the page, not an input
  await page.keyboard.press('Space');
  await sleep(10000);
  const m1 = await metrics();
  await page.keyboard.press('Space');
  result.editor = wu.end();
  result.page = {
    ...dom,
    jsHeapMB: +(m1.JSHeapUsedSize / 2 ** 20).toFixed(1),
    documents: m1.Documents, frames: m1.Frames, jsListeners: m1.JSEventListeners,
    pageMainThreadSecondsPlaying10s: +((m1.TaskDuration - m0.TaskDuration)).toFixed(2),
    scriptSecondsPlaying10s: +((m1.ScriptDuration - m0.ScriptDuration)).toFixed(2),
    layoutsPlaying10s: m1.LayoutCount - m0.LayoutCount,
  };
  // the libraries: technique wall and inspiration wall (looping previews)
  for (const [label, tab] of [['Techniques', 'techniques'], ['Inspiration', 'inspiration']]) {
    const wl = new Window(tab); active = [wl];
    await page.click(`button[aria-label="${label}"]`).catch(() => {});
    await sleep(25000);
    result[tab] = { ...wl.end(), ...(await page.evaluate(() => ({ videosPlaying: [...document.querySelectorAll('video')].filter((v) => !v.paused).length, videos: document.querySelectorAll('video').length, tiles: document.querySelectorAll('.tile, .inspo').length }))) };
    await page.keyboard.press('Escape').catch(() => {});
    await page.click(`button[aria-label="${label}"]`).catch(() => {});
    await sleep(500);
  }
  await browser.close();
  // the UI closed: what the editor keeps holding afterwards (render browser, caches)
  const wa = new Window('after use'); active = [wa];
  await sleep(Number(arg('--after', 75)) * 1000);
  result.afterUse = wa.end();
} catch (e) {
  result.error = String(e?.stack || e);
} finally {
  clearInterval(sampler);
  server.kill('SIGTERM');
  await sleep(1500);
  try { server.kill('SIGKILL'); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
}
const out = arg('--json');
if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
if (result.error) { console.error(log.slice(-3000)); process.exit(1); }
