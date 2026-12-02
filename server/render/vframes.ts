import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { bin } from '../bin.ts';
import { probeFootage } from './fastpath.ts';

/**
 * Footage frames for export, decoded by ffmpeg instead of the render browser.
 *
 * Seeking a <video> per frame in headless Chromium is what broke long exports: every seek of a long-GOP 1080p file
 * decodes from the previous keyframe, the media pipeline keeps buffering a multi-GB file, and after a few hundred
 * seeks the renderer runs out of memory and dies ("Target page, context or browser has been closed"). Here a
 * decoder session is an ffmpeg process that streams frames sequentially from a start time; an export asks for
 * consecutive times, so almost every frame is just the next one off the pipe (no seek, no decode from keyframe,
 * constant memory). A jump backwards or far ahead starts a new session at that time.
 */

interface Key { file: string; w: number; h: number }
interface Frame { t: number; jpg: Buffer }
interface Session extends Key {
  key: string;
  /** the page (renderer) that opened the session: another page only takes it over once it sat idle */
  owner: string;
  /** where ffmpeg was started (-ss); decoded frames carry their own times */
  t0: number;
  /** frame on screen for the last request (the newest frame with time <= that request) */
  cur: Frame | null;
  /** decoded frames not consumed yet, in order */
  frames: Frame[];
  /** frame times reported by showinfo (stderr) not yet matched to a JPEG (stdout) */
  times: number[];
  jpgs: Buffer[];
  proc: ChildProcess;
  buf: Buffer;
  errBuf: string;
  ended: boolean;
  waiter: (() => void) | null;
  lastUsed: number;
  chain: Promise<unknown>;
}

const MAX_SESSIONS = Number(process.env.STUDIO_VFRAME_SESSIONS) || 6;
/** a session nobody read from for this long is closed (a page that moved on, a finished segment) */
const IDLE_MS = 8_000;
/** how far ahead (seconds) reading on through the pipe still beats starting a new decoder at the target */
const SKIP_AHEAD_S = 4;
/** a session starts this much before the requested time, so the frame on screen at that time is surely decoded */
const PRE_ROLL_S = 0.5;
/** float slack when comparing a request time with a frame time */
const EPS = 1e-4;
const sessions = new Set<Session>();

const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);
const keyOf = (k: Key) => `${k.file}|${k.w}x${k.h}`;
const jpegMatrix = (file: string) => `in_color_matrix=${probeFootage(file)?.matrix || 'auto'}:out_color_matrix=bt601:out_range=full`;

function spawnSession(k: Key, t: number, owner: string): Session {
  const t0 = Math.max(0, t - PRE_ROLL_S);
  // no fps filter: frames come at the file's own times (showinfo reports each one), and a request picks the frame a
  // <video> would show — the newest one at or before t. (An fps= grid anchored at an arbitrary start rounded near
  // ties and now and then gave the neighbouring frame.)
  // JPEG is BT.601 full range to the browser: convert from the source's own matrix (a plain range change showed HD
  // footage with BT.709 colours read as BT.601 — reds and greens shifted against the editor's preview)
  const vf = `scale=${k.w}:${k.h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic:${jpegMatrix(k.file)},format=yuvj420p,showinfo`;
  const proc = spawn(bin('ffmpeg'), ['-hide_banner', '-nostats', '-loglevel', 'info', '-nostdin', '-threads', '2', '-ss', t0.toFixed(6), '-i', k.file, '-an', '-sn', '-dn',
    '-filter_threads', '1', '-vf', vf, '-fps_mode', 'passthrough', '-f', 'image2pipe', '-c:v', 'mjpeg', '-threads', '1', '-q:v', '2', '-strict', 'unofficial', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const s: Session = { ...k, key: keyOf(k), owner, t0, cur: null, frames: [], times: [], jpgs: [], proc, buf: Buffer.alloc(0), errBuf: '', ended: false, waiter: null, lastUsed: Date.now(), chain: Promise.resolve() };
  const wake = () => { const w = s.waiter; s.waiter = null; w?.(); };
  const pair = () => {
    while (s.times.length && s.jpgs.length) s.frames.push({ t: s.t0 + s.times.shift()!, jpg: s.jpgs.shift()! });
    // backpressure: a session runs at most a few frames ahead of the export
    if (s.frames.length >= 8) proc.stdout!.pause();
    wake();
  };
  proc.stdout!.on('data', (d: Buffer) => {
    s.buf = s.buf.length ? Buffer.concat([s.buf, d]) : d;
    // the mjpeg muxer writes whole JPEGs back to back; entropy-coded data never contains FF D9, so EOI ends a frame
    for (;;) {
      const a = s.buf.indexOf(SOI);
      if (a < 0) { s.buf = Buffer.alloc(0); break; }
      const b = s.buf.indexOf(EOI, a + 2);
      if (b < 0) { if (a > 0) s.buf = s.buf.subarray(a); break; }
      s.jpgs.push(Buffer.from(s.buf.subarray(a, b + 2)));
      s.buf = s.buf.subarray(b + 2);
    }
    pair();
  });
  proc.stderr!.on('data', (d: Buffer) => {
    s.errBuf += d.toString();
    const lines = s.errBuf.split('\n');
    s.errBuf = lines.pop()!;
    for (const l of lines) {
      const m = /Parsed_showinfo.*\bpts_time:\s*(-?[\d.]+(?:e[-+]?\d+)?)/.exec(l);
      if (m) s.times.push(Number(m[1]));
    }
    pair();
  });
  const end = () => { s.ended = true; wake(); };
  proc.on('close', end);
  proc.on('error', end);
  sessions.add(s);
  return s;
}

/** next decoded frame, or null at the end of the file */
async function peek(s: Session): Promise<Frame | null> {
  while (!s.frames.length) {
    if (s.ended) return null;
    s.proc.stdout!.resume();
    await new Promise<void>((r) => { s.waiter = r; });
  }
  return s.frames[0];
}

function close(s: Session) {
  sessions.delete(s);
  try { s.proc.kill('SIGKILL'); } catch {}
}

/** a session can answer t if it has not gone past t yet and t is not far ahead of it */
function canServe(s: Session, t: number) {
  const at = s.cur ? s.cur.t : s.t0;
  if (s.cur && t < s.cur.t - EPS) return false; // already showing a later frame
  if (!s.cur && t < s.t0) return false;
  return t - at <= SKIP_AHEAD_S;
}

/** frame of `file` a <video> would show at source time t, as a JPEG no larger than w×h (aspect kept) */
export function videoFrameAt(file: string, t: number, o: { w: number; h: number; rate?: number; owner?: string }): Promise<Buffer> {
  const owner = o.owner || '';
  const k: Key = { file, w: Math.max(2, Math.round(o.w)), h: Math.max(2, Math.round(o.h)) };
  const key = keyOf(k);
  t = Math.max(0, t);
  // the session closest behind t (several exports / pages each keep their own position)
  let best: Session | null = null, bestGap = Infinity;
  for (const s of sessions) {
    if (s.key !== key || !canServe(s, t)) continue;
    // a session another page is still reading from is not taken over (it would be read past that page's position
    // and the page would have to start a fresh decoder from the keyframe)
    if (owner && s.owner && s.owner !== owner && Date.now() - s.lastUsed < 1500) continue;
    const gap = t - (s.cur ? s.cur.t : s.t0);
    if (gap < bestGap) { best = s; bestGap = gap; }
  }
  const s = best || (() => {
    if (sessions.size >= MAX_SESSIONS) close([...sessions].sort((a, b) => a.lastUsed - b.lastUsed)[0]);
    return spawnSession(k, t, owner);
  })();
  s.lastUsed = Date.now();
  if (owner) s.owner = owner;
  // requests on one session run in order (two pages could ask for neighbouring frames at once)
  const run = s.chain.then(async () => {
    if (!canServe(s, t)) throw new Error('stale session');
    for (;;) {
      const f = await peek(s);
      if (!f || f.t > t + EPS) break; // end of file, or the next frame is still in the future
      s.cur = f;
      s.frames.shift();
      if (s.frames.length < 4) s.proc.stdout!.resume();
    }
    if (s.cur) return s.cur.jpg;
    // nothing at or before t: t is before the first frame (show the first) or past the end (show the last)
    const first = await peek(s);
    if (first) return first.jpg;
    if (t > 0.05) { const e = await lastFrameOf(k); if (e) return e; }
    throw new Error('no frame decoded');
  });
  s.chain = run.catch(() => {});
  return run.catch(async (e) => {
    if ((e as Error).message === 'stale session') return videoFrameAt(file, t, o);
    throw e;
  });
}

const tails = new Map<string, Buffer | null>();
async function lastFrameOf(k: Key): Promise<Buffer | null> {
  const key = keyOf(k);
  if (tails.has(key)) return tails.get(key)!;
  const out = await new Promise<Buffer | null>((resolve) => {
    const p = spawn(bin('ffmpeg'), ['-v', 'error', '-nostdin', '-sseof', '-1', '-i', k.file, '-an', '-vf', `scale=${k.w}:${k.h}:force_original_aspect_ratio=decrease:force_divisible_by=2:${jpegMatrix(k.file)},format=yuvj420p`,
      '-q:v', '2', '-strict', 'unofficial', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('close', () => {
      const all = Buffer.concat(chunks);
      const a = all.lastIndexOf(SOI);
      resolve(a >= 0 ? all.subarray(a) : null);
    });
    p.on('error', () => resolve(null));
  });
  tails.set(key, out);
  return out;
}

/** decoder sessions open right now (tests / diagnostics) */
export const vframeSessions = () => sessions.size;
export function closeVideoFrameSessions() { for (const s of [...sessions]) close(s); }

setInterval(() => {
  const now = Date.now();
  for (const s of [...sessions]) if (now - s.lastUsed > IDLE_MS) close(s);
}, 2000).unref();

export const isReadableFile = (f: string) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
