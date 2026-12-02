#!/usr/bin/env node
// Long-export stress test: boots the editor in a temp sandbox and builds the timeline that broke real long exports —
// scene clips that each play long 1080p footage inside their own page (a <video data-start> in the clip, the pattern of
// a documentary where every chapter's footage lives in its chapter clip), plus footage on the video track and an
// overlay clip on top for the whole length. Then it exports and checks what came out: duration, frame count, audio,
// and that frames from the clip footage actually moved (a stuck or black <video> is a silent failure).
//
// Run: node scripts/export-stress.mjs [--minutes 3] [--chapters 3] [--workers 2] [--bitrate 20M] [--kill-browser 40]
//   --layout clip     (default) footage plays inside each chapter clip, a LIVE overlay on top for the whole length
//   --layout track    footage on the video track, chapter titles + lower thirds (--overlay sparse|full|none)
//   --shards K        renders K video-only shards, then joins them with the audio (the cloud export flow, locally)
//   --kill-browser N  SIGKILLs the render browser every N seconds during the export (crash recovery must cope)
//   --restart-at S    kills the whole editor S seconds into the export, restarts it and lets the export resume
// Needs the web UI built (npm run build:web). Exit code 0 only if the output passes every check.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const MIN = Number(arg('--minutes', 3)), CH = Number(arg('--chapters', 3)), WORKERS = arg('--workers', '2');
const SHARDS = Number(arg('--shards', 0));
const LAYOUT = arg('--layout', 'clip'), OVERLAY = arg('--overlay', LAYOUT === 'clip' ? 'full' : 'sparse');
const BITRATE = arg('--bitrate', '20M'), KILL_EVERY = Number(arg('--kill-browser', 0)), RESTART_AT = Number(arg('--restart-at', 0));
const D = Math.round(MIN * 60);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smashcut-stress-'));
const PORT = 5400 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

async function api(method, url, body) {
  // retried on network errors: after a long synchronous step (making footage) the server has closed the idle
  // keep-alive socket and the first request on it fails
  let r;
  for (let i = 0; ; i++) {
    try { r = await fetch(BASE + url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); break; }
    catch (e) { if (i >= 3) throw e; await sleep(500); }
  }
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(j)}`);
  return j;
}

const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ renderWorkers: Number(WORKERS) }));
const projDir = path.join(tmp, 'projects', 'stress');
let server, serverLog = '', segPlan = '';
function startServer() {
  server = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'server/index.ts'), projDir], {
    cwd: ROOT, env: { ...process.env, STUDIO_PORT: String(PORT), STUDIO_HOME: home, STUDIO_PROJECTS: path.join(tmp, 'projects') }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => { serverLog += d; for (const l of String(d).split('\n')) if (/\[profile\]|export:/.test(l)) { log(l.trim()); if (/frames in \d+ segments/.test(l)) segPlan = l.trim(); } });
  server.stderr.on('data', (d) => (serverLog += d));
  const me = server;
  server.on('exit', (code, sig) => { serverLog += `\n[editor exited: ${code ?? sig}]\n`; if (me === server && !stopping) log(`editor exited unexpectedly: ${code ?? sig}`); });
}
let stopping = false;
async function waitServer() { for (let i = 0; i < 240; i++) { try { if ((await (await fetch(BASE + '/api/state')).json()).project) return; } catch {} await sleep(500); } throw new Error('server did not start'); }
function browserPids() {
  try { return execFileSync('pgrep', ['-f', `headless|chrom`]).toString().trim().split('\n').map(Number).filter((p) => p && isDescendant(p, server.pid)); } catch { return []; }
}
function isDescendant(pid, root) {
  for (let p = pid, i = 0; p > 1 && i < 20; i++) {
    if (p === root) return true;
    try { p = Number(fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1].split(' ')[1]); } catch { return false; }
  }
  return false;
}

// ---- resource sampling: every process under the editor (node, render browser, ffmpeg), once a second ----
const CLK = Number(execFileSync('getconf', ['CLK_TCK']).toString()) || 100;
const kindOf = (comm) => /chrom|headless/i.test(comm) ? 'chrome' : /ffmpeg|ffprobe/.test(comm) ? 'ffmpeg' : /node|tsx/.test(comm) ? 'node' : 'other';
const cpuSeen = new Map(); // pid → { kind, cpu }
const peak = { rss: 0, threads: 0, procs: 0, rssBy: {}, threadsBy: {} };
let cpuSamples = [], diskPeak = 0;
function procs(root) {
  const all = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); const i = st.lastIndexOf(') ');
      const f = st.slice(i + 2).split(' ');
      all.push({ pid: +d, ppid: +f[1], cpu: (+f[11] + +f[12]) / CLK, threads: +f[17], rss: +f[21] * 4096, comm: fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0')[0] || st.slice(st.indexOf('(') + 1, i) });
    } catch {}
  }
  const kids = new Map(); for (const p of all) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const out = []; const walk = (pid) => { for (const c of kids.get(pid) || []) { out.push(c); walk(c.pid); } };
  const self = all.find((p) => p.pid === root); if (self) out.push(self); walk(root);
  return out;
}
function sample() {
  if (!server?.pid) return;
  const ps = procs(server.pid);
  let rss = 0, th = 0; const rssBy = {}, thBy = {};
  for (const p of ps) {
    const k = kindOf(p.comm);
    rss += p.rss; th += p.threads; rssBy[k] = (rssBy[k] || 0) + p.rss; thBy[k] = (thBy[k] || 0) + p.threads;
    cpuSeen.set(p.pid, { kind: k, cpu: p.cpu });
  }
  peak.rss = Math.max(peak.rss, rss); peak.threads = Math.max(peak.threads, th); peak.procs = Math.max(peak.procs, ps.length);
  for (const k in rssBy) peak.rssBy[k] = Math.max(peak.rssBy[k] || 0, rssBy[k]);
  for (const k in thBy) peak.threadsBy[k] = Math.max(peak.threadsBy[k] || 0, thBy[k]);
}
function cpuBy() { const by = {}; let all = 0; for (const v of cpuSeen.values()) { by[v.kind] = (by[v.kind] || 0) + v.cpu; all += v.cpu; } return { all, by }; }
function du(dir) { try { return Number(execFileSync('du', ['-sb', dir]).toString().split('\t')[0]); } catch { return 0; } }

let result = { ok: false };
const t0 = Date.now();
try {
  // footage: a moving test pattern with a burnt-in timecode, long-GOP 1080p at a documentary-like bitrate, with audio
  const chapterLen = D / CH;
  log(`making ${CH}× ${chapterLen.toFixed(0)} s of 1080p footage at ${BITRATE}…`);
  // made before the editor starts (a long synchronous step), then moved into the project
  const made = path.join(tmp, 'footage');
  fs.mkdirSync(made, { recursive: true });
  for (let c = 0; c < CH; c++) {
    // brightness = 20 + (frame number × 7 mod 210): every output frame can be checked against the exact source frame
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `nullsrc=s=192x108:r=30:d=${chapterLen + 2},geq=lum='20+mod(N*7\\,210)':cb=128:cr=128,scale=1920:1080,noise=alls=10:allf=t`, '-f', 'lavfi', '-i', `sine=f=${300 + c * 110}:d=${chapterLen + 2}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', BITRATE, '-g', '250', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(made, `chapter${c}.mp4`)]);
  }
  startServer();
  await waitServer();
  const p = await api('GET', '/api/project');
  const media = path.join(projDir, 'media');
  fs.mkdirSync(media, { recursive: true });
  for (let c = 0; c < CH; c++) fs.renameSync(path.join(made, `chapter${c}.mp4`), path.join(media, `chapter${c}.mp4`));
  const clip = async (id, dur, js, css) => {
    await api('POST', '/api/clips', { id, name: id, duration: dur });
    fs.writeFileSync(path.join(projDir, 'clips', id, 'clip.js'), js);
    fs.writeFileSync(path.join(projDir, 'clips', id, 'style.css'), css);
  };
  const live = () => clip('overlay', D, `studio.clip({ duration: ${D}, setup(root, p, { tl }) { root.innerHTML = '<div class="t">LIVE</div>'; tl.to(root.querySelector('.t'), { x: 1500, duration: ${D}, ease: 'none' }, 0); } });\n`, `.t{position:absolute;bottom:40px;left:40px;font:700 40px Inter;color:#ff2d55}`)
    .then(() => api('POST', '/api/items', { kind: 'clip', ref: 'overlay', start: 0, duration: D, track: 'g2' })); // top track (tracks are listed top first)
  if (LAYOUT === 'clip') {
    // one chapter clip per chapter: a full-frame <video> of that chapter's footage + a title on top
    for (let c = 0; c < CH; c++) {
      const id = `chapter${c}`;
      await clip(id, chapterLen, `studio.clip({
  duration: ${chapterLen},
  setup(root, p, { tl }) {
    root.innerHTML = '<video class="fill" data-start="0" muted playsinline preload="auto" src="../../media/chapter${c}.mp4"></video><div class="title">Chapter ${c + 1}</div>';
    tl.from(root.querySelector('.title'), { opacity: 0, y: 40, duration: 1 }, 0.5);
  },
});\n`, `.fill{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}.title{position:absolute;left:80px;bottom:80px;font:700 96px Inter,sans-serif;color:#fff;text-shadow:0 4px 20px #000}`);
      await api('POST', '/api/items', { kind: 'clip', ref: id, start: c * chapterLen, duration: chapterLen, track: 'g1' }); // under the overlay
    }
    // a "LIVE" overlay over everything for the whole length
    if (OVERLAY !== 'none') await live();
  } else {
    // the usual documentary edit: chapter footage on the video track, an animated chapter title for its first 4 s and
    // a lower third for 6 s every 30 s (graphics on screen ~30 % of the time); --overlay full adds the LIVE bug too
    for (let c = 0; c < CH; c++) await api('POST', '/api/items', { kind: 'media', ref: `chapter${c}.mp4`, start: c * chapterLen, duration: chapterLen });
    await clip('title', 4, `studio.clip({ duration: 4, setup(root, p, { tl }) { root.innerHTML = '<div class="title">Chapter</div>'; tl.from(root.querySelector('.title'), { opacity: 0, y: 40, duration: 1 }, 0.3).to(root.querySelector('.title'), { opacity: 0, duration: 0.6 }, 3.3); } });\n`, `.title{position:absolute;left:80px;bottom:80px;font:700 96px Inter,sans-serif;color:#fff;text-shadow:0 4px 20px #000}`);
    await clip('lower', 6, `studio.clip({ duration: 6, setup(root, p, { tl }) { root.innerHTML = '<div class="lt"><b>Jane Doe</b><br>Field researcher</div>'; tl.from(root.querySelector('.lt'), { x: -700, duration: 0.6, ease: 'power3.out' }, 0).to(root.querySelector('.lt'), { x: -700, duration: 0.5 }, 5.4); } });\n`, `.lt{position:absolute;left:0;bottom:120px;width:640px;padding:24px 48px;background:rgba(10,10,20,.82);color:#fff;font:400 34px/1.3 Inter,sans-serif;border-left:10px solid #ff2d55}`);
    if (OVERLAY !== 'none') {
      for (let c = 0; c < CH; c++) await api('POST', '/api/items', { kind: 'clip', ref: 'title', start: c * chapterLen, duration: Math.min(4, chapterLen) });
      for (let t = 10; t + 6 <= D; t += 30) await api('POST', '/api/items', { kind: 'clip', ref: 'lower', start: t, duration: 6 });
    }
    if (OVERLAY === 'full') await live();
  }
  const clipItems = (await api('GET', '/api/project')).items.filter((i) => i.kind === 'clip').length;
  log(`timeline ready: ${D} s, ${p.width}x${p.height}@${p.fps}, ${WORKERS} render workers`);

  // --shards K: the distributed export of cloud/modal_export.py, run locally — K video-only shard exports on frame
  // boundaries, then one export that joins them and mixes the audio (checked like any other export below)
  let shardParts = null;
  if (SHARDS > 1) {
    shardParts = [];
    const fr = Math.round(D * p.fps), per = Math.ceil(fr / SHARDS);
    for (let a = 0; a < fr; a += per) {
      let j = await api('POST', '/api/export', { format: 'mp4', from: a / p.fps, to: Math.min(fr, a + per) / p.fps, name: `shard${a}`, videoOnly: true });
      while (j.status === 'running') { await sleep(1000); j = (await api('GET', '/api/state')).jobs.find((x) => x.id === j.id) || j; }
      if (j.status !== 'done') throw new Error(`shard at frame ${a}: ${j.error}`);
      shardParts.push(path.join(projDir, j.output));
      log(`shard ${shardParts.length}: frames ${a}–${Math.min(fr, a + per)} → ${j.output}`);
    }
  }
  const job0 = await api('POST', '/api/export', { format: 'mp4', from: 0, to: D, name: 'stress', ...(shardParts ? { videoParts: shardParts } : {}) });
  let job = job0, lastLog = 0, lastKill = Date.now(), kills = 0, restarted = false, maxRss = 0;
  const xStart = Date.now();
  const cpu0 = cpuBy();
  const sampler = setInterval(() => { try { sample(); } catch {} }, 1000);
  let lastDu = 0;
  while (true) {
    let st;
    try { st = await api('GET', '/api/state'); } catch { await sleep(1000); continue; }
    job = st.jobs.find((j) => j.id === job.id) || st.jobs.find((j) => j.status === 'running') || job;
    try { const rss = execFileSync('ps', ['-A', '-o', 'rss=']).toString().split('\n').reduce((n, x) => n + (+x || 0), 0) / 1024; maxRss = Math.max(maxRss, rss); } catch {}
    if (Date.now() - lastDu > 15000) { lastDu = Date.now(); diskPeak = Math.max(diskPeak, du(path.join(projDir, '.studio'))); }
    if (Date.now() - lastLog > 15000) { lastLog = Date.now(); log(`${(job.progress * 100).toFixed(1)}% ${job.stage} (editor tree RSS ${Math.round(peak.rss / 2 ** 20)} MB peak, ${peak.threads} threads peak)`); }
    if (job.status !== 'running') break;
    if (KILL_EVERY && Date.now() - lastKill > KILL_EVERY * 1000) {
      lastKill = Date.now();
      const pids = browserPids();
      if (pids.length) { kills++; log(`chaos: SIGKILL render browser (${pids.length} processes)`); for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
    if (RESTART_AT && !restarted && Date.now() - xStart > RESTART_AT * 1000) {
      restarted = true;
      log('chaos: killing the editor mid-export and starting it again');
      stopping = true; server.kill('SIGKILL'); for (const pid of browserPids()) try { process.kill(pid, 'SIGKILL'); } catch {}
      await sleep(1000);
      stopping = false; startServer(); await waitServer();
      await api('POST', '/api/export/resume', {}).catch(() => null);
      const st2 = await api('GET', '/api/state');
      job = st2.jobs.find((j) => j.status === 'running') || job;
    }
    await sleep(1000);
  }
  const wall = (Date.now() - xStart) / 1000;
  clearInterval(sampler); sample();
  diskPeak = Math.max(diskPeak, du(path.join(projDir, '.studio')));
  const cpu1 = cpuBy();
  const MB = (b) => Math.round(b / 2 ** 20);
  const bench = {
    layout: LAYOUT, overlay: OVERLAY, videoSeconds: D, clips: clipItems, mediaFiles: CH, renderWorkers: Number(WORKERS), cpus: os.cpus().length,
    renderSeconds: Math.round(wall), realtimeFactor: +(wall / D).toFixed(2),
    peakRamMB: MB(peak.rss), peakRamByMB: Object.fromEntries(Object.entries(peak.rssBy).map(([k, v]) => [k, MB(v)])),
    peakThreads: peak.threads, peakThreadsBy: peak.threadsBy, peakProcesses: peak.procs,
    cpuSeconds: Math.round(cpu1.all - cpu0.all), avgCoresBusy: +((cpu1.all - cpu0.all) / wall).toFixed(2),
    cpuSecondsBy: Object.fromEntries(Object.entries(cpu1.by).map(([k, v]) => [k, Math.round(v - (cpu0.by[k] || 0))])),
    peakCacheDiskMB: MB(diskPeak),
  };
  if (job.status !== 'done') throw new Error(`export ${job.status}: ${job.error}`);
  const out = path.join(projDir, job.output);
  const pr = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,nb_read_packets:format=duration', '-of', 'json', out]).toString());
  const vid = pr.streams.find((s) => s.codec_type === 'video'), aud = pr.streams.find((s) => s.codec_type === 'audio');
  // every output frame: the footage patch (right middle, clear of titles) must carry the brightness of its source frame
  const W = 64, H = 36;
  // the expected value is measured on the source file itself, not computed from the generator's formula: the
  // footage encoder (ultrafast, ABR) leaves a few skip-block frames that repeat the previous frame's brightness
  const fsz = W * H * 1.5, chFrames = Math.round(chapterLen * p.fps);
  const patches = (file) => {
    const r = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${W}:${H}:flags=area`, '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-'], { maxBuffer: 2 ** 32 });
    const v = [];
    for (let k = 0; k < Math.floor(r.length / fsz); k++) {
      let sum = 0, n = 0;
      for (let y = 12; y < 26; y++) for (let x = 52; x < 62; x++) { sum += r[k * fsz + y * W + x]; n++; }
      v.push(sum / n);
    }
    return v;
  };
  const srcPatches = Array.from({ length: CH }, (_, c) => patches(path.join(media, `chapter${c}.mp4`)));
  const outPatches = patches(out), nOut = outPatches.length;
  let wrong = 0, black = 0; const wrongAt = [];
  for (let k = 0; k < nOut; k++) {
    const got = outPatches[k], local = k % chFrames, src = srcPatches[Math.min(CH - 1, Math.floor(k / chFrames))], want = +src[local].toFixed(1);
    if (got < 12) black++;
    // the frame is identified by the nearest source frame around it (two lossy generations move a flat patch by a few
    // levels at hard brightness cuts; the formula steps 7 levels per frame, so a neighbour is never that close)
    let nearer = false;
    for (let d = -2; d <= 2; d++) if (d && src[local + d] != null && Math.abs(src[local + d] - want) > 1 && Math.abs(got - src[local + d]) + 1.5 < Math.abs(got - want)) nearer = true;
    if (nearer || Math.abs(got - want) > 8) { wrong++; if (wrongAt.length < 10) wrongAt.push(`${k}: got ${got.toFixed(1)} want ${want}`); }
  }
  // quality: SSIM of the footage area clear of every overlay (top-right quarter of the frame) against the source
  // footage, every 7th frame (coprime with the footage's 30-frame brightness cycle, whose wrap is a hard cut) — the loss of the whole decode → composite → capture → encode chain
  let ssim = null;
  {
    const ins = [], cat = [];
    for (let c = 0; c < CH; c++) { ins.push('-t', String(chapterLen), '-i', path.join(media, `chapter${c}.mp4`)); cat.push(`[${c + 1}:v]`); }
    // frames are paired by index (the ssim filter pairs by timestamp, and the export's millisecond timestamps paired
    // neighbouring grain frames)
    const crop = `crop=960:540:960:0,select='not(mod(n,7))',setpts=N/${p.fps}/TB`;
    const r = spawnSync('ffmpeg', ['-v', 'info', '-nostats', '-i', out, ...ins, '-lavfi', `${cat.join('')}concat=n=${CH}:v=1:a=0,${crop}[ref];[0:v]${crop}[dist];[dist][ref]ssim`, '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 26 });
    const m = /SSIM .*All:([0-9.]+)/.exec(r.stderr || '');
    if (m) ssim = +m[1];
  }
  const expectFrames = Math.round(D * p.fps);
  const checks = {
    duration: Math.abs(Number(pr.format.duration) - D) < 0.2,
    frames: Math.abs(Number(vid?.nb_read_packets) - expectFrames) <= 1,
    audio: !!aud,
    notBlack: black === 0,
    exactFrames: wrong === 0,
  };
  result = { ok: Object.values(checks).every(Boolean), checks, bench, ssim, segPlan, seconds: D, frames: Number(vid?.nb_read_packets), expectFrames, black, wrongFrames: wrong, wrongAt,
    wallSeconds: Math.round(wall), fps: +(expectFrames / wall).toFixed(2), browserKills: kills, restarted, peakSystemRssMB: Math.round(maxRss), file: out };
} catch (e) {
  result = { ok: false, error: String(e?.message || e) };
  console.error(serverLog.slice(-4000));
} finally {
  console.log(JSON.stringify(result, null, 2));
  const outArg = arg('--json'); if (outArg) { fs.writeFileSync(outArg, JSON.stringify(result, null, 2)); fs.writeFileSync(outArg.replace(/\.json$/, '') + '.server.log', serverLog); }
  stopping = true;
  server?.kill('SIGKILL');
  await sleep(500);
  if (!process.argv.includes('--keep')) fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(result.ok ? 0 : 1);
}
