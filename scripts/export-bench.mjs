#!/usr/bin/env node
// Export benchmark: boots the editor in a temp sandbox, lays gallery clips end to end, exports the timeline and
// reports wall time per stage plus CPU and peak resident memory of the whole process tree
// (server + render browser and its renderer/GPU processes + ffmpeg), sampled every 200 ms.
// Run: node scripts/export-bench.mjs [--clips 4] [--seconds 3] [--workers 2] [--format mp4|prores|webm|gif] [--blur 4] [--alpha] [--video] [--json out.json]
//   --video puts a generated 1080p footage clip (with audio) under the graphics for the whole export
//   --workers pins settings.renderWorkers (2 = what an 8 GB laptop gets by default)
// Needs the web UI built (npm run build:web).
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const CLIPS = Number(arg('--clips', 4)), SECS = Number(arg('--seconds', 3)), WORKERS = arg('--workers', '2'), FORMAT = arg('--format', 'mp4');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smashcut-xbench-'));
const PORT = 4990 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLK = Number(execFileSync('getconf', ['CLK_TCK']).toString()) || 100;

function tree(rootPid) {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,comm=']).toString().trim().split('\n')
    .map((l) => { const m = l.trim().split(/\s+/); return { pid: +m[0], ppid: +m[1], rss: +m[2] * 1024, time: m[3], comm: m.slice(4).join(' ') }; });
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const res = [];
  const walk = (pid) => { for (const c of kids.get(pid) || []) { res.push(c); walk(c.pid); } };
  const self = rows.find((r) => r.pid === rootPid);
  if (self) res.push(self);
  walk(rootPid);
  return res;
}
const cpuSec = (t) => { let d = 0, s = t; if (s.includes('-')) { const [a, b] = s.split('-'); d = +a; s = b; } const p = s.split(':').map(Number); while (p.length < 3) p.unshift(0); return d * 86400 + p[0] * 3600 + p[1] * 60 + p[2]; };
const cpuOf = (pid) => { try { const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (+f[11] + +f[12]) / CLK; } catch { return null; } };
const kindOf = (comm) => /chrom|headless/i.test(comm) ? 'browser' : /ffmpeg|ffprobe/.test(comm) ? 'ffmpeg' : /node|tsx/.test(comm) ? 'node' : comm.split('/').pop();
const seen = new Map();
let peak = 0; const peakByKind = {};
function sample(rootPid) {
  let rss = 0; const by = {};
  for (const p of tree(rootPid)) {
    rss += p.rss;
    const k = kindOf(p.comm); by[k] = (by[k] || 0) + p.rss;
    seen.set(p.pid, { cpu: cpuOf(p.pid) ?? cpuSec(p.time), comm: p.comm });
  }
  peak = Math.max(peak, rss);
  for (const [k, v] of Object.entries(by)) peakByKind[k] = Math.max(peakByKind[k] || 0, v);
}
const totalCpu = () => [...seen.values()].reduce((n, v) => n + v.cpu, 0);

async function api(method, url, body) {
  const r = await fetch(BASE + url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(j)}`);
  return j;
}

const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ renderWorkers: Number(WORKERS) }));
const server = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'server/index.ts'), path.join(tmp, 'projects', 'bench')], {
  cwd: ROOT, env: { ...process.env, STUDIO_PORT: String(PORT), STUDIO_HOME: home, STUDIO_PROJECTS: path.join(tmp, 'projects') }, stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));

let result;
try {
  for (let i = 0; i < 120; i++) { try { if ((await (await fetch(BASE + '/api/state')).json()).project) break; } catch {} await sleep(500); }
  const g = (await api('GET', '/api/gallery')).filter((x) => x.kind === 'clip' && x.origin === 'builtin');
  for (let i = 0; i < CLIPS; i++) await api('POST', '/api/gallery/use', { origin: 'builtin', kind: 'clip', id: g[i % g.length].id, place: { start: i * SECS, duration: SECS } });
  if (process.argv.includes('--video')) {
    const f = path.join(tmp, 'footage.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=1920x1080:r=30:d=${CLIPS * SECS}`, '-f', 'lavfi', '-i', `sine=f=440:d=${CLIPS * SECS}`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', f]);
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(f)], { type: 'video/mp4' }), 'footage.mp4');
    const [info] = await (await fetch(BASE + '/api/media/upload', { method: 'POST', body: fd })).json();
    await api('POST', '/api/items', { kind: 'media', ref: info.file, start: 0, duration: CLIPS * SECS });
  }
  const p = await api('GET', '/api/project');
  const timer = setInterval(() => { try { sample(server.pid); } catch {} }, 200);
  sample(server.pid);
  const cpu0 = totalCpu();
  const t0 = Date.now();
  const job0 = await api('POST', '/api/export', { format: FORMAT, from: 0, to: CLIPS * SECS, motionBlur: Number(arg('--blur', 1)), transparent: process.argv.includes('--alpha') });
  const stages = {}; let last = null, lastAt = t0, job = job0;
  const etaLog = [];
  while (true) {
    job = (await api('GET', '/api/state')).jobs.find((j) => j.id === job0.id) || job;
    const key = job.stageKey || job.stage;
    if (key !== last) { if (last) stages[last] = (stages[last] || 0) + (Date.now() - lastAt); last = key; lastAt = Date.now(); }
    if (job.etaAt != null) etaLog.push({ at: Date.now() - t0, eta: job.etaAt - Date.now(), progress: job.progress });
    if (job.status !== 'running') break;
    await sleep(250);
  }
  if (last) stages[last] = (stages[last] || 0) + (Date.now() - lastAt);
  clearInterval(timer);
  sample(server.pid);
  const wall = (Date.now() - t0) / 1000;
  // what came out: duration, frames, pixel format, audio; with --alpha the share of transparent pixels in frame 1
  let output;
  if (job.output) {
    const f = path.join((await api('GET', '/api/state')).dir, job.output);
    const pr = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,nb_read_frames:format=duration', '-of', 'json', f]).toString());
    output = { file: path.basename(f), duration: +Number(pr.format.duration).toFixed(2), streams: pr.streams.map((x) => [x.codec_type, x.codec_name, x.pix_fmt, x.nb_read_frames].filter(Boolean).join(' ')) };
    if (process.argv.includes('--alpha')) {
      // share of transparent pixels in the first frame, decoded as the receiving editor would (libvpx keeps VP9 alpha)
      const raw = execFileSync('ffmpeg', ['-v', 'error', ...(FORMAT === 'webm' ? ['-c:v', 'libvpx-vp9'] : []), '-i', f, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 });
      let clear = 0; for (let i = 3; i < raw.length; i += 4) if (raw[i] < 250) clear++;
      output.transparentShare = +(clear / (raw.length / 4)).toFixed(3);
    }
  }
  const frames = Math.round(CLIPS * SECS * p.fps);
  // how good was the ETA? (predicted finish vs actual, at 25 / 50 / 75 % of the wall time)
  const etaCheck = [0.25, 0.5, 0.75].map((f) => { const e = etaLog.find((x) => x.at >= f * wall * 1000); return e ? { at: `${Math.round(f * 100)}%`, predictedTotalS: +((e.at + e.eta) / 1000).toFixed(1) } : null; }).filter(Boolean);
  result = {
    status: job.status, error: job.error, output, format: FORMAT, size: `${p.width}x${p.height}@${p.fps}`, frames, renderWorkers: Number(WORKERS), cpus: os.cpus().length,
    wallSeconds: +wall.toFixed(1), framesPerSecond: +(frames / wall).toFixed(1),
    stagesSeconds: Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, +(v / 1000).toFixed(1)])),
    cpuSeconds: +(totalCpu() - cpu0).toFixed(1),
    peakRssMB: Math.round(peak / 2 ** 20), peakRssByKindMB: Object.fromEntries(Object.entries(peakByKind).map(([k, v]) => [k, Math.round(v / 2 ** 20)])),
    ...(etaCheck.length ? { etaCheck } : {}),
  };
  console.log(JSON.stringify(result, null, 2)); if (process.env.SHOWLOG) console.log(log.split("\n").filter((l) => l.includes("PROF")).join("\n"));
  const out = arg('--json'); if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
} catch (e) {
  console.error(e); console.error(log.slice(-3000)); process.exitCode = 1;
} finally {
  server.kill();
  await sleep(300);
  fs.rmSync(tmp, { recursive: true, force: true });
}
