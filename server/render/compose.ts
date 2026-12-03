import sharp from 'sharp';
import { msg, fill } from '../i18n.ts';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import type { ExportJob, Item, Project } from '../../shared/types.ts';
import { cur, pbase } from '../project.ts';
import { bus } from '../bus.ts';
import { nid, slug, sha1 } from '../util.ts';
import { bin, filterComplexFileArgs } from '../bin.ts';
import { BASE_URL, getSettings } from '../config.ts';

import { withPage, availableMemoryMB } from './browser.ts';
import { renderMusic } from './music.ts';


const VISUAL = new Set(['video', 'graphics']);

/** visual items bottom → top that are visible at time t */
export function visualLayers(p: Project, t?: number): Item[] {
  const out: Item[] = [];
  for (const tr of [...p.tracks].reverse()) {
    if (!VISUAL.has(tr.kind) || tr.hidden) continue;
    const items = p.items.filter((i) => i.track === tr.id && (i.kind === 'clip' || i.kind === 'media' || (i.kind === 'generated' && i.generated?.output)) && (t == null || (t >= i.start && t < i.start + i.duration)));
    out.push(...items.sort((a, b) => a.start - b.start));
  }
  return out;
}

function mediaFile(i: Item) { return i.kind === 'generated' ? i.generated!.output! : i.ref; }
function isImage(f: string) { return /\.(png|jpe?g|webp|gif|svg)$/i.test(f); }

// ---------------- browser compositor (same Player as the editor) ----------------
interface Manifest { project: Project; frames: Record<string, { src: string; fps: number; w: number; h: number }>; transparent?: boolean; clips: unknown[]; music: unknown[]; media: unknown[] }
const manifests = new Map<string, Manifest>();
export function getManifest(id: string) { return manifests.get(id); }

/** build a render manifest for the time window [from, to] */
async function makeManifest(from: number, to: number, opts: { transparent?: boolean } = {}): Promise<string> {
  const store = cur();
  const p0 = store.project;
  // transparent output = graphics only (to composite over footage elsewhere)
  // only layers that touch the window are mounted in the renderer (fast single frames)
  const touches = (i: Item) => i.start < to + 0.25 && i.start + i.duration > from - 0.25;
  const project: Project = { ...p0, items: p0.items.filter((i) => touches(i) && (!opts.transparent || i.kind === 'clip')) };
  // footage on the video track: the renderer shows frames the editor decodes on demand (/api/render/vframe, one
  // ffmpeg stream per footage file and position) — nothing extracted to disk, no wait before the first frame
  const frames: Manifest['frames'] = {};
  for (const it of visualLayers(project)) {
    if (it.kind !== 'media' && it.kind !== 'generated') continue;
    const f = mediaFile(it);
    if (isImage(f)) continue;
    frames[it.id] = { src: `${pbase()}/media/${f.split('/').map(encodeURIComponent).join('/')}`, fps: project.fps, w: project.width, h: project.height };
  }
  const id = nid();
  manifests.set(id, { project, frames, transparent: opts.transparent, clips: store.listClips(), music: store.listMusic(), media: store.listMedia() });
  setTimeout(() => manifests.delete(id), 6 * 3600_000);
  return id;
}

/** open the renderer page for a manifest and run fn with a frame grabber */
async function withRenderer<T>(manifestId: string, size: { width: number; height: number }, fn: (seek: (t: number) => Promise<void>, grab: (fmt: 'png' | 'jpeg') => Promise<Buffer>, errors: string[]) => Promise<T>, onPage?: (page: { close: () => Promise<void> }) => void, o: { retries?: number } = {}): Promise<T> {
  // retries: how often withPage may run fn again on a fresh page after a browser crash. An export passes 0 — it writes
  // frames into an encoder as it goes and resumes after the last one itself; a silent re-run would write them twice.
  return withPage(size, async (page, errors) => {
    onPage?.(page); // lets an export cancel close the page mid-frame (heavy WebGL / motion-blur frames take seconds)
    await page.goto(`${BASE_URL}/render.html?m=${manifestId}&p=${cur().id}`, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => (window as any).__render, null, { timeout: 20000 });
    await page.evaluate(() => (window as any).__render.ready);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    const grab = async (fmt: 'png' | 'jpeg') => Buffer.from((await cdp.send('Page.captureScreenshot', { format: fmt, quality: fmt === 'jpeg' ? 95 : undefined, optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false })).data, 'base64');
    const seek = (t: number) => page.evaluate((t) => (window as any).__render.seek(t), t);
    return fn(seek, grab, errors);
  }, { retries: o.retries });
}

/** composite the whole timeline at project time t → PNG (exactly what the viewer and export show) */
export async function compositeFrame(t: number): Promise<{ png: Buffer; errors: string[] }> {
  const p = cur().project;
  const id = await makeManifest(t, t + 1 / p.fps);
  try {
    return await withRenderer(id, { width: p.width, height: p.height }, async (seek, grab, errors) => {
      await seek(t);
      return { png: await grab('png'), errors };
    });
  } finally { manifests.delete(id); }
}

/** composite many project times with a few renderer pages (much cheaper than compositeFrame per time); frames in input order */
export async function compositeFrames(times: number[], o: { fmt?: 'png' | 'jpeg'; workers?: number } = {}): Promise<{ frames: Buffer[]; errors: string[] }> {
  const p = cur().project;
  if (!times.length) return { frames: [], errors: [] };
  const id = await makeManifest(Math.min(...times), Math.max(...times) + 1 / p.fps);
  const frames: Buffer[] = new Array(times.length);
  const errors: string[] = [];
  const order = times.map((t, i) => [t, i] as const).sort((a, b) => a[0] - b[0]);
  const W = Math.max(1, Math.min(o.workers || 2, Math.ceil(order.length / 8)));
  const per = Math.ceil(order.length / W);
  try {
    await Promise.all(Array.from({ length: W }, (_, w) => order.slice(w * per, (w + 1) * per)).filter((c) => c.length).map((chunk) =>
      withRenderer(id, { width: p.width, height: p.height }, async (seek, grab, errs) => {
        for (const [t, i] of chunk) { await seek(t); frames[i] = await grab(o.fmt || 'jpeg'); }
        errors.push(...errs);
      })));
    return { frames, errors: [...new Set(errors)] };
  } finally { manifests.delete(id); }
}

/** grid of images with captions → PNG (used for contact sheets, before/after) */
export async function sheet(cells: { png: Buffer; caption: string }[], opts: { cols?: number; width?: number; checker?: boolean; bg?: string } = {}) {
  const cols = opts.cols || Math.min(4, cells.length);
  const width = opts.width || 1600;
  // shrink every image to its cell before embedding: full-size PNGs as base64 overflow the DevTools pipe (100 MB) and kill the browser
  const cellW = Math.max(64, Math.ceil((width - 8 * (cols + 1)) / cols));
  const keepAlpha = opts.checker !== false;
  const imgs = await Promise.all(cells.map(async (c) => {
    try {
      const img = sharp(c.png).resize({ width: cellW, withoutEnlargement: true });
      return keepAlpha ? `data:image/png;base64,${(await img.png().toBuffer()).toString('base64')}` : `data:image/jpeg;base64,${(await img.jpeg({ quality: 88 }).toBuffer()).toString('base64')}`;
    } catch { return `data:image/png;base64,${c.png.toString('base64')}`; }
  }));
  cells = cells.map((c, i) => ({ ...c, src: imgs[i] }));
  return withPage({ width, height: 200 }, async (page) => {
    const bgCell = opts.checker !== false ? 'background:repeating-conic-gradient(#1d1d22 0 25%,#2a2a31 0 50%) 0 0/20px 20px' : `background:${opts.bg || '#000'}`;
    await page.setContent(`<body style="margin:0;background:#0b0b0d;font:600 15px/1.3 ui-monospace,monospace;color:#c9c9d1"><div style="display:grid;grid-template-columns:repeat(${cols},1fr);gap:8px;padding:8px">${cells.map((c) => `<div><div style="${bgCell}"><img style="width:100%;display:block" src="${(c as { src?: string }).src}"></div><div style="padding:4px 2px">${c.caption}</div></div>`).join('')}</div></body>`, { waitUntil: 'load' });
    return page.screenshot({ type: 'png', fullPage: true });
  });
}

/** draw comment annotations (pin, rect, number) on a frame */
export async function annotate(png: Buffer, size: { width: number; height: number }, marks: { x: number; y: number; w?: number; h?: number; n: number; text: string }[]) {
  return withPage(size, async (page) => {
    await page.setContent(`<body style="margin:0;position:relative;width:${size.width}px;height:${size.height}px;overflow:hidden;font:700 28px system-ui">
      <img style="position:absolute;inset:0;width:100%;height:100%" src="data:image/png;base64,${png.toString('base64')}">
      ${marks.map((m) => `
        ${m.w && m.h ? `<div style="position:absolute;left:${m.x * 100}%;top:${m.y * 100}%;width:${m.w * 100}%;height:${m.h * 100}%;border:5px solid #ff2d55;border-radius:6px;box-shadow:0 0 0 3px rgba(0,0,0,.6)"></div>` : ''}
        <div style="position:absolute;left:${m.x * 100}%;top:${m.y * 100}%;transform:translate(-50%,-50%);width:54px;height:54px;border-radius:50%;background:#ff2d55;color:#fff;display:flex;align-items:center;justify-content:center;border:4px solid #fff;box-shadow:0 4px 16px rgba(0,0,0,.6)">${m.n}</div>
        <div style="position:absolute;left:calc(${m.x * 100}% + 40px);top:calc(${m.y * 100}% - 20px);max-width:40%;background:rgba(0,0,0,.82);color:#fff;padding:8px 14px;border-radius:8px;font:600 24px/1.25 system-ui">${escapeHtml(m.text)}</div>`).join('')}
    </body>`, { waitUntil: 'load' });
    return page.screenshot({ type: 'png' });
  });
}
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

// ---------------- export ----------------
export type ExportFormat = 'mp4' | 'prores' | 'webm' | 'gif';
export interface ExportOptions {
  from?: number;
  to?: number;
  name?: string;
  format?: ExportFormat;
  /** output scale (0.5 / 1 / 2) */
  scale?: number;
  quality?: 'high' | 'standard' | 'small';
  /** motion blur: sub-frames per frame (1 = off, 4–8 typical) */
  motionBlur?: number;
  /** transparent background (prores/webm only): drops the project background colour */
  transparent?: boolean;
}

const jobs = new Map<string, ExportJob>();
const aborts = new Map<string, { aborted: boolean; kill?: () => void; pages?: Set<{ close: () => Promise<void> }> }>();
/** export jobs of the current project */
export function getJobs() { const id = cur().id; return [...jobs.values()].filter((j) => !j.project || j.project === id); }
export function cancelExport(id: string) {
  const a = aborts.get(id);
  if (!a) return false;
  a.aborted = true;
  a.kill?.();
  for (const pg of a.pages || []) pg.close().catch(() => {});
  return true;
}

export function startExport(opts: ExportOptions = {}): ExportJob {
  const store = cur();
  const p = store.project;
  const end = Math.max(0, ...p.items.map((i) => i.start + i.duration));
  const from = Math.max(0, opts.from ?? 0);
  const to = Math.min(opts.to ?? (end || p.duration), end || p.duration);
  const job: ExportJob = { id: nid(), project: store.id, status: 'running', progress: 0, stage: 'preparing', stageKey: 'preparing', from, to, startedAt: Date.now() };
  jobs.set(job.id, job);
  const signal = { aborted: false, pages: new Set() } as { aborted: boolean; kill?: () => void; pages: Set<{ close: () => Promise<void> }> };
  aborts.set(job.id, signal);
  const emit = () => bus.send({ type: 'export', job: { ...job } });
  emit();
  // remember the unfinished export so it resumes after an editor restart (cached frames are reused)
  const activeFile = store.p('.studio', 'exports', 'active.json');
  fs.mkdirSync(path.dirname(activeFile), { recursive: true });
  fs.writeFileSync(activeFile, JSON.stringify({ ...opts, from, to }));
  (async () => {
    try {
      const eta = etaTracker();
      job.output = await exportRange({ ...opts, from, to, name: opts.name || p.name }, (stage, prog, params) => { job.stage = fill(stage, params); job.stageKey = stage; job.stageParams = params; job.progress = prog; job.etaAt = eta(prog); emit(); }, signal);
      job.status = 'done'; job.progress = 1; job.etaAt = undefined; job.stage = 'done'; job.stageKey = 'done'; job.stageParams = undefined;
    } catch (e) {
      job.status = 'error';
      job.error = signal.aborted ? 'Cancelled' : (e as Error).message.slice(-2000);
    }
    aborts.delete(job.id);
    try { fs.rmSync(activeFile, { force: true }); } catch {}
    emit();
  })();
  return job;
}

/**
 * Finish-time estimate from progress samples: the rate over the last ~20 s (so it follows the render slowing down
 * on heavy scenes or speeding up past them), blended with the rate since the first frame for stability.
 * Nothing until 5 s of frames and 5 % progress have been seen — the first frames include page boot.
 */
function etaTracker() {
  const samples: { t: number; p: number }[] = [];
  let first: { t: number; p: number } | null = null;
  return (prog: number): number | undefined => {
    const now = Date.now();
    if (prog < 0.04) return undefined;
    first ??= { t: now, p: prog };
    samples.push({ t: now, p: prog });
    while (samples.length > 2 && now - samples[0].t > 20_000) samples.shift();
    if (now - first.t < 5000 || prog - first.p < 0.05) return undefined;
    const rate = (a: { t: number; p: number }) => (prog - a.p) / Math.max(1, now - a.t);
    const r = 0.6 * rate(samples[0]) + 0.4 * rate(first);
    return r > 0 ? Math.round(now + (1 - prog) / r) : undefined;
  };
}

/** resume an export that was running when the editor stopped */
export function resumeExport() {
  const f = cur().p('.studio', 'exports', 'active.json');
  if (!fs.existsSync(f)) return null;
  // an export started (e.g. over the API) before the project finished opening is the one to keep: a second run of the
  // same range would race it on the same segment files
  if (getJobs().some((j) => j.status === 'running')) return null;
  try {
    const opts = JSON.parse(fs.readFileSync(f, 'utf8'));
    bus.send({ type: 'notice', level: 'info', ...msg('Resuming the export interrupted by a restart (finished frames come from the cache)') });
    return startExport(opts);
  } catch { fs.rmSync(f, { force: true }); return null; }
}

const QUALITY = { high: 15, standard: 19, small: 26 } as const;
/** longest export segment (seconds of output): one renderer page + one encoder each */
const SEGMENT_S = 8;
/** renderer failures in a row without a single new frame (crash, killed browser, hung frame) before the export fails */
const SEGMENT_ATTEMPTS = 5;
/** …and gives up after this many renderer failures in one segment even if each one made some progress */
const SEGMENT_MAX_CRASHES = 40;
/** longest a single frame may take (seek + capture) before its page is treated as hung */
const FRAME_TIMEOUT_MS = Number(process.env.STUDIO_FRAME_TIMEOUT_MS) || 180_000;
/** below this much available memory, extra render pages wait for a running one to finish */
const MIN_FREE_MB = 1200;

export async function exportRange(o: ExportOptions & { from: number; to: number; name: string }, progress: (stage: string, p: number, params?: Record<string, string | number>) => void = () => {}, signal: { aborted: boolean; kill?: () => void; pages?: Set<{ close: () => Promise<void> }> } = { aborted: false }): Promise<string> {
  const store = cur();
  const p = store.project;
  const { from, to } = o;
  const format: ExportFormat = o.format || 'mp4';
  const alphaOut = (format === 'prores' || format === 'webm') && !!o.transparent;
  const N = Math.max(1, Math.min(16, Math.round(o.motionBlur || 1)));
  const shutter = 0.5;
  const scale = o.scale && o.scale > 0 ? o.scale : 1;
  const D = Math.max(1 / p.fps, to - from);
  const fps = p.fps;
  const check = () => { if (signal.aborted) throw new Error('cancelled'); };

  // 1) music
  progress('music', 0.02);
  const inWin = (it: Item) => it.start < to && it.start + it.duration > from;
  for (const it of p.items.filter((i) => i.kind === 'music' && inWin(i))) { check(); await renderMusic(it.ref); }
  check();

  // 2) render + encode in segments. Each segment is a short time window: its renderer page mounts only the layers
  // of that window (a page holding the whole timeline took ~1.3 GB), and its frames go straight into an encoder
  // (no JPEG dump on disk, and encoding overlaps rendering instead of running after it). Finished segments stay in
  // the cache, so an interrupted export resumes at the first unfinished one.
  const outFrames = Math.max(1, Math.round(D * fps));
  const total = outFrames * N;
  const workers = Math.max(1, getSettings().renderWorkers);
  const segLen = Math.max(1, Math.min(Math.ceil(outFrames / workers), Math.round(SEGMENT_S * fps)));
  const segs: [number, number][] = [];
  for (let a = 0; a < outFrames; a += segLen) segs.push([a, Math.min(outFrames, a + segLen)]);
  const pngIn = alphaOut || format === 'gif';
  const workDir = store.p('.studio', 'cache', 'segments', sha1(JSON.stringify({ v: 4, from, to, N, alphaOut, format, q: o.quality, scale, p: JSON.stringify(p), design: fs.existsSync(store.p('design.json')) ? fs.readFileSync(store.p('design.json'), 'utf8') : '' })));
  fs.mkdirSync(workDir, { recursive: true });
  const timeOf = (j: number) => from + Math.floor(j / N) / fps + (N > 1 ? ((j % N) / N) * (shutter / fps) : 0);

  let v = 'format=rgba';
  if (N > 1) v += `${alphaOut ? ',premultiply=inplace=1' : ''},tmix=frames=${N},select='eq(mod(n\\,${N})\\,${N - 1})'${alphaOut ? ',unpremultiply=inplace=1' : ''},setpts=N/(${fps}*TB)`; // retime the kept frames (an fps= filter here dropped the last one)
  const outW = Math.round((p.width * scale) / 2) * 2, outH = Math.round((p.height * scale) / 2) * 2;
  if (scale !== 1) v += `,scale=${outW}:${outH}:flags=lanczos`;
  const tags709 = ',setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv';
  const tags = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
  // encoders share the CPU with the renderer pages and only need to keep up with one page (~3–10 fps): x264 runs
  // single-threaded with a short lookahead (~235 MB instead of ~550 MB at 1080p, still ~35 fps); others get a few threads
  const threads = String(Math.max(1, Math.floor(os.cpus().length / workers)));
  let segVf: string, segCodec: string[];
  if (format === 'mp4') { segVf = `${v},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p${tags709}`; segCodec = ['-c:v', 'libx264', '-preset', o.quality === 'small' ? 'medium' : 'slow', '-crf', String(QUALITY[o.quality || 'standard']), '-profile:v', 'high', '-threads', '1', '-x264-params', 'rc-lookahead=10', ...tags]; }
  else if (format === 'prores') { segVf = `${v},scale=out_color_matrix=bt709:out_range=tv,format=${alphaOut ? 'yuva444p10le' : 'yuv422p10le'}${tags709}`; segCodec = ['-c:v', 'prores_ks', '-profile:v', alphaOut ? '4444' : '3', '-vendor', 'apl0', ...(alphaOut ? ['-alpha_bits', '16'] : []), '-threads', threads, ...tags]; }
  else if (format === 'webm') { segVf = `${v},scale=out_color_matrix=bt709:out_range=tv,format=${alphaOut ? 'yuva420p' : 'yuv420p'}${tags709}`; segCodec = ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(o.quality === 'small' ? 38 : o.quality === 'high' ? 24 : 30), '-row-mt', '1', '-deadline', 'good', '-cpu-used', '2', '-threads', threads, ...(alphaOut ? ['-auto-alt-ref', '0'] : []), ...tags]; }
  else { segVf = v; segCodec = ['-c:v', 'ffv1', '-threads', threads]; } // gif: lossless segments, the palette is built over the whole clip at the end

  const encoders = new Set<ReturnType<typeof spawn>>();
  signal.kill = () => { for (const e of encoders) e.kill('SIGKILL'); };
  /** one encoder per chunk: frames in through stdin, a finished .mkv out (renamed into place only when complete) */
  const startEncoder = (file: string) => {
    const part = file.replace(/\.mkv$/, '.part.mkv');
    const proc = spawn(bin('ffmpeg'), ['-y', '-v', 'error', '-threads', '1', '-filter_threads', '1', '-f', 'image2pipe', '-framerate', String(fps * N), '-c:v', pngIn ? 'png' : 'mjpeg', '-i', 'pipe:0', '-vf', segVf, ...segCodec, '-r', String(fps), '-an', part]);
    encoders.add(proc);
    let err = '', exited = false;
    proc.stderr.on('data', (d) => (err += d));
    proc.stdin.on('error', () => {}); // a dead encoder surfaces through its exit code
    const closed = new Promise<number | null>((r) => { proc.on('close', (code) => { exited = true; encoders.delete(proc); r(code); }); proc.on('error', () => { exited = true; r(-1); }); });
    const dead = () => new Error(signal.aborted ? 'cancelled' : 'encoder exited: ' + err.slice(-1000));
    return {
      // never waits forever: an encoder that exits while its pipe is full rejects the pending write
      write: (buf: Buffer) => new Promise<void>((resolve, reject) => {
        if (exited) return reject(dead());
        if (proc.stdin.write(buf)) return resolve();
        const onDrain = () => resolve();
        proc.stdin.once('drain', onDrain);
        closed.then(() => { proc.stdin.off('drain', onDrain); reject(dead()); });
      }),
      finish: async () => {
        proc.stdin.end();
        const code = await closed;
        if (code !== 0) throw new Error(signal.aborted ? 'cancelled' : 'ffmpeg failed: ' + err.slice(-3000));
        fs.renameSync(part, file);
      },
      kill: () => { proc.kill('SIGKILL'); fs.rmSync(part, { force: true }); },
    };
  };

  // finished chunks of a segment: seg-<i>-<from>-<to>.mkv (output frame numbers); a crash keeps the frames rendered
  // so far as a chunk and the retry continues after them, so repeated crashes still make progress
  const chunkName = (i: number, x: number, y: number) => path.join(workDir, `seg-${String(i).padStart(5, '0')}-${String(x).padStart(7, '0')}-${String(y).padStart(7, '0')}.mkv`);
  const chunksOf = (i: number) => {
    const pre = `seg-${String(i).padStart(5, '0')}-`;
    const all = fs.readdirSync(workDir).filter((f) => f.startsWith(pre) && f.endsWith('.mkv') && !f.endsWith('.part.mkv'))
      .map((f) => { const m = /-(\d+)-(\d+)\.mkv$/.exec(f)!; return { file: path.join(workDir, f), x: +m[1], y: +m[2] }; }).sort((u, v) => u.x - v.x);
    // the contiguous run from the segment start (anything else is a leftover of an interrupted run)
    const out: typeof all = []; let at = segs[i][0];
    for (const c of all) if (c.x === at && c.y > c.x) { out.push(c); at = c.y; }
    return { chunks: out, end: at };
  };

  let done = 0;
  let failed: Error | null = null;
  const report = () => progress(N > 1 ? 'frames {done}/{total} (motion blur ×{n})' : 'frames {done}/{total}', 0.04 + 0.92 * (done / total), { done, total, n: N });
  const renderSegment = async (i: number) => {
    const [a, b] = segs[i];
    let pos = chunksOf(i).end;
    done += (pos - a) * N; report();
    let fruitless = 0, crashes = 0;
    while (pos < b) {
      if (failed) throw new Error('cancelled');
      const manifestId = await makeManifest(timeOf(pos * N), timeOf(b * N - 1) + 1 / fps, { transparent: alphaOut });
      const file = chunkName(i, pos, b);
      const enc = startEncoder(file);
      let rendered = 0, hung = false;
      let page: { close: () => Promise<void> } | null = null;
      // watchdog: a frame that takes minutes means a hung page (a stuck seek never rejects) — close it and retry
      let watchdog: NodeJS.Timeout | null = null;
      const arm = () => { if (watchdog) clearTimeout(watchdog); watchdog = setTimeout(() => { hung = true; page?.close().catch(() => {}); }, FRAME_TIMEOUT_MS); };
      try {
        await withRenderer(manifestId, { width: p.width, height: p.height }, async (seek, grab) => {
          for (let j = pos * N; j < b * N; j++) {
            check();
            if (failed) throw new Error('cancelled');
            arm();
            await seek(timeOf(j));
            await enc.write(await grab(pngIn ? 'png' : 'jpeg'));
            rendered++; done++;
            if (done % 5 === 0) report();
          }
        }, (pg) => { page = pg; arm(); (signal.pages ??= new Set()).add(pg); if (signal.aborted) pg.close().catch(() => {}); }, { retries: 0 });
        if (watchdog) clearTimeout(watchdog);
        await enc.finish();
        pos = b;
      } catch (e) {
        if (watchdog) clearTimeout(watchdog);
        if (signal.aborted) { enc.kill(); throw new Error('cancelled'); } // the page was closed by cancel
        if ((e as Error).message === 'cancelled' || failed) { enc.kill(); throw e; }
        // keep the whole frames rendered before the crash as a finished chunk
        const kept = Math.floor(rendered / N);
        let saved = false;
        if (kept > 0) {
          const keepFile = chunkName(i, pos, pos + kept);
          try { await enc.finish(); fs.renameSync(file, keepFile); saved = probeFrames(keepFile) === kept; if (!saved) fs.rmSync(keepFile, { force: true }); } catch { enc.kill(); }
        } else enc.kill();
        done -= rendered - (saved ? kept * N : 0);
        if (saved) { pos += kept; fruitless = 0; } else fruitless++;
        crashes++;
        report();
        const why = hung ? `a frame hung for ${FRAME_TIMEOUT_MS / 1000} s` : String((e as Error).message).split('\n')[0];
        if (fruitless >= SEGMENT_ATTEMPTS || crashes >= SEGMENT_MAX_CRASHES) {
          throw new Error(`segment ${i + 1}/${segs.length} (${(from + a / fps).toFixed(1)}–${(from + b / fps).toFixed(1)} s) stopped at ${(from + pos / fps).toFixed(2)} s after ${crashes} renderer failures: ${why}`);
        }
        console.warn(`  export: segment ${i + 1}/${segs.length} renderer failed at ${(from + pos / fps).toFixed(2)} s (${why}); kept ${saved ? kept : 0} frames, continuing`);
        await new Promise((r) => setTimeout(r, 500 * Math.min(8, fruitless + 1)));
      } finally { manifests.delete(manifestId); if (page) signal.pages?.delete(page); }
    }
  };
  // a pool of renderWorkers pages takes segments in timeline order; a worker beyond the first waits while the machine
  // is short of memory, so a small laptop renders on fewer pages instead of swapping
  let next = 0, active = 0;
  const worker = async (w: number) => {
    while (!failed && next < segs.length) {
      if (w > 0) while (active > 0 && availableMemoryMB() < MIN_FREE_MB) { check(); await new Promise((r) => setTimeout(r, 500)); }
      const i = next++;
      if (i >= segs.length) return;
      active++;
      // a failure stops the other workers at their next frame (their own catch closes their encoders)
      try { await renderSegment(i); } catch (e) { failed ??= e as Error; throw e; } finally { active--; }
    }
  };
  report();
  const results = await Promise.allSettled(Array.from({ length: Math.min(workers, segs.length) }, (_, w) => worker(w)));
  if (signal.aborted) throw new Error('cancelled');
  if (failed) throw failed;
  const rej = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
  if (rej) throw rej.reason;
  check();

  // 3) join the segments (stream copy) + audio mix with fades
  progress('encoding', 0.96);
  const listFile = path.join(workDir, 'segments.txt');
  fs.writeFileSync(listFile, segs.flatMap((_, i) => chunksOf(i).chunks.map((c) => `file '${c.file.replace(/'/g, "'\\''")}'`)).join('\n'));
  const args: string[] = ['-y', '-v', 'error', '-progress', 'pipe:1', '-nostats', '-f', 'concat', '-safe', '0', '-i', listFile];
  const filters: string[] = [];
  if (format === 'gif') filters.push(`[0:v]fps=${Math.min(fps, 20)},split[g1][g2];[g1]palettegen=stats_mode=diff:max_colors=256[pal];[g2][pal]paletteuse=dither=sierra2_4a:diff_mode=rectangle[vout]`);

  let n = 1;
  const audioIns: string[] = [];
  if (format !== 'gif') {
    const mutedTracks = new Set(p.tracks.filter((t) => t.muted).map((t) => t.id));
    for (const it of p.items) {
      if (mutedTracks.has(it.track) || !inWin(it)) continue;
      const s = Math.max(it.start, from), e = Math.min(it.start + it.duration, to);
      const w = { start: s - from, dur: e - s, srcIn: it.in + (s - it.start) };
      let src: string | null = null;
      if (it.kind === 'music') { const info = store.musicInfo(it.ref); if (info.rendered) src = store.p(info.rendered); }
      else if (it.kind === 'media' || it.kind === 'generated') {
        const f = mediaFile(it);
        const mi = store.mediaInfo(f);
        if (mi.type === 'audio' || (mi.type === 'video' && mi.hasAudio)) src = store.p('media', f);
      }
      if (!src || !fs.existsSync(src)) continue;
      const idx = n++;
      args.push('-ss', w.srcIn.toFixed(3), '-t', w.dur.toFixed(3), '-i', src);
      const ms = Math.round(w.start * 1000);
      filters.push(`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=eval=frame:volume='${gainExpr(it, s - it.start)}',adelay=${ms}:all=1[a${audioIns.length}]`);
      audioIns.push(`[a${audioIns.length}]`);
    }
    if (audioIns.length) filters.push(`${audioIns.join('')}amix=inputs=${audioIns.length}:normalize=0:dropout_transition=0,alimiter=limit=0.97,apad,atrim=0:${D.toFixed(3)}[aout]`);
    else { args.push('-f', 'lavfi', '-t', D.toFixed(3), '-i', 'anullsrc=r=48000:cl=stereo'); filters.push(`[${n++}:a]anull[aout]`); }
  }

  const outDir = store.p('.studio', 'exports');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const oext = { mp4: 'mp4', prores: 'mov', webm: 'webm', gif: 'gif' }[format];
  const out = path.join(outDir, `${slug(o.name)}-${stamp}${alphaOut ? '-alpha' : ''}.${oext}`);
  const filterFile = path.join(store.p('.studio'), `filter-${nid()}.txt`);
  fs.writeFileSync(filterFile, filters.join(';\n'));
  args.push(...filterComplexFileArgs(filterFile));
  if (format === 'gif') args.push('-map', '[vout]', '-loop', '0');
  else args.push('-map', '0:v', '-c:v', 'copy', '-map', '[aout]');
  if (format === 'mp4') args.push('-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart');
  if (format === 'prores') args.push('-c:a', 'pcm_s16le');
  if (format === 'webm') args.push('-c:a', 'libopus', '-b:a', '192k');
  args.push('-t', D.toFixed(3), out);

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(bin('ffmpeg'), args);
    signal.kill = () => proc.kill('SIGKILL');
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    proc.stdout.on('data', (d) => {
      const m = /out_time_ms=(\d+)/.exec(String(d));
      if (m) progress('encoding', 0.96 + 0.04 * Math.min(1, Number(m[1]) / 1e6 / D));
    });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(signal.aborted ? 'cancelled' : 'ffmpeg failed: ' + err.slice(-3000)))));
  });
  fs.rmSync(filterFile, { force: true });
  if (signal.aborted) { fs.rmSync(out, { force: true }); throw new Error('cancelled'); }
  if (!process.env.STUDIO_KEEP_FRAMES) fs.rmSync(workDir, { recursive: true, force: true });
  return path.relative(store.dir, out).split(path.sep).join('/');
}

/** ffmpeg volume expression reproducing audioGain(): fades / dips of in/out transitions (t is window-local) */
function gainExpr(it: Item, offset: number): string {
  const vol = (it.volume ?? 1).toFixed(4);
  const parts = [vol];
  const x = (expr: string) => `max(0,min(1,${expr}))`;
  const gainy = (tp?: string) => tp === 'fade' || tp === 'dip-black' || tp === 'dip-white';
  const fin = it.fx?.in, fout = it.fx?.out;
  if (fin && gainy(fin.type) && fin.duration > 0) { const d = Math.min(fin.duration, it.duration); parts.push(`(1-pow(1-${x(`(t+${offset.toFixed(4)})/${d.toFixed(4)}`)},3))`); }
  if (fout && gainy(fout.type) && fout.duration > 0) { const d = Math.min(fout.duration, it.duration); parts.push(`pow(${x(`(${it.duration.toFixed(4)}-(t+${offset.toFixed(4)}))/${d.toFixed(4)}`)},3)`); }
  return parts.join('*').replace(/,/g, '\\,');
}

/** video frames in a finished chunk (packet count; chunks are short) */
function probeFrames(file: string): number {
  try {
    const out = execFileSync(bin('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file], { timeout: 60_000 }).toString().trim();
    return Number(out) || 0;
  } catch { return -1; }
}
