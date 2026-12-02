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

interface Key { file: string; w: number; h: number; rate: number }
interface Session extends Key {
  key: string;
  /** source time of frame 0 of the pipe — always on the frame grid (k / rate) */
  t0: number;
  /** the page (renderer) that opened the session: another page only takes it over once it sat idle */
  owner: string;
  /** index of the next frame the pipe will give (frame k shows source time t0 + k / rate) */
  next: number;
  last: Buffer | null;
  proc: ChildProcess;
  buf: Buffer;
  frames: Buffer[];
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
const sessions = new Set<Session>();

const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);

function spawnSession(k: Key, t: number, owner: string): Session {
  // snap the start to the frame grid and seek a quarter frame early: seeking to t itself (a decimal string rounded
  // up past the frame's pts) made ffmpeg's accurate seek drop that frame and the fps filter duplicate the next one
  // into slot 0 — the export showed frame k+1 at time k. From a quarter frame early, frame 0 is the frame at t0.
  const t0 = Math.round(t * k.rate) / k.rate;
  const ss = Math.max(0, t0 - 0.25 / k.rate);
  // JPEG is BT.601 full range to the browser: convert from the source's own matrix (a plain range change showed HD
  // footage with BT.709 colours read as BT.601 — reds and greens shifted against the editor's preview)
  const vf = `fps=${k.rate},scale=${k.w}:${k.h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic:${jpegMatrix(k.file)},format=yuvj420p`;
  const proc = spawn(bin('ffmpeg'), ['-v', 'error', '-nostdin', '-threads', '2', '-ss', ss.toFixed(6), '-i', k.file, '-an', '-sn', '-dn', '-filter_threads', '1', '-vf', vf,
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-threads', '1', '-q:v', '2', '-strict', 'unofficial', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const s: Session = { ...k, key: keyOf(k), t0, owner, next: 0, last: null, proc, buf: Buffer.alloc(0), frames: [], ended: false, waiter: null, lastUsed: Date.now(), chain: Promise.resolve() };
  const wake = () => { const w = s.waiter; s.waiter = null; w?.(); };
  proc.stdout!.on('data', (d: Buffer) => {
    s.buf = s.buf.length ? Buffer.concat([s.buf, d]) : d;
    // the mjpeg muxer writes whole JPEGs back to back; entropy-coded data never contains FF D9, so EOI ends a frame
    for (;;) {
      const a = s.buf.indexOf(SOI);
      if (a < 0) { s.buf = Buffer.alloc(0); break; }
      const b = s.buf.indexOf(EOI, a + 2);
      if (b < 0) { if (a > 0) s.buf = s.buf.subarray(a); break; }
      s.frames.push(Buffer.from(s.buf.subarray(a, b + 2)));
      s.buf = s.buf.subarray(b + 2);
    }
    // backpressure: a session runs at most a few frames ahead of the export
    if (s.frames.length >= 6) proc.stdout!.pause();
    wake();
  });
  proc.stderr!.on('data', () => {});
  const end = () => { s.ended = true; wake(); };
  proc.on('close', end);
  proc.on('error', end);
  sessions.add(s);
  return s;
}

const jpegMatrix = (file: string) => `in_color_matrix=${probeFootage(file)?.matrix || 'auto'}:out_color_matrix=bt601:out_range=full`;
const keyOf = (k: Key) => `${k.file}|${k.w}x${k.h}@${k.rate}`;

async function nextFrame(s: Session): Promise<Buffer | null> {
  while (!s.frames.length) {
    if (s.ended) return null;
    s.proc.stdout!.resume();
    await new Promise<void>((r) => { s.waiter = r; });
  }
  const f = s.frames.shift()!;
  if (s.frames.length < 3) s.proc.stdout!.resume();
  s.next++;
  s.last = f;
  return f;
}

function close(s: Session) {
  sessions.delete(s);
  try { s.proc.kill('SIGKILL'); } catch {}
}

/** frame of `file` showing source time t, as a JPEG no larger than w×h (aspect kept) */
export function videoFrameAt(file: string, t: number, o: { w: number; h: number; rate: number; owner?: string }): Promise<Buffer> {
  const owner = o.owner || '';
  const k: Key = { file, w: Math.max(2, Math.round(o.w)), h: Math.max(2, Math.round(o.h)), rate: Math.max(1, Math.min(240, o.rate)) };
  const key = keyOf(k);
  t = Math.max(0, t);
  // a session already at or a little before this time (several exports / pages each keep their own position)
  let best: Session | null = null, bestGap = Infinity;
  for (const s of sessions) {
    if (s.key !== key) continue;
    const idx = Math.round((t - s.t0) * k.rate);
    const gap = idx - s.next; // frames to read through; -1 = the frame it gave last
    if (gap < -1 || gap > SKIP_AHEAD_S * k.rate || (gap === -1 && !s.last)) continue;
    // a session another page is still reading from is not taken over (it would be read past that page's position
    // and the page would have to start a fresh decoder from the keyframe)
    if (owner && s.owner && s.owner !== owner && Date.now() - s.lastUsed < 1500) continue;
    if (gap < bestGap) { best = s; bestGap = gap; }
  }
  const s = best || (() => {
    if (sessions.size >= MAX_SESSIONS) {
      const lru = [...sessions].sort((a, b) => a.lastUsed - b.lastUsed)[0];
      close(lru);
    }
    return spawnSession(k, t, owner);
  })();
  s.lastUsed = Date.now();
  if (owner) s.owner = owner;
  // requests on one session run in order (two pages could ask for neighbouring frames at once)
  const run = s.chain.then(async () => {
    const idx = Math.max(0, Math.round((t - s.t0) * k.rate));
    if (idx === s.next - 1 && s.last) return s.last;
    if (idx < s.next - 1) throw new Error('stale session');
    let f: Buffer | null = s.last;
    while (s.next <= idx) {
      const n = await nextFrame(s);
      if (!n) break; // past the end of the file: hold the last frame, as a <video> does
      f = n;
    }
    if (!f) {
      // nothing decoded at all (t past the end): take the final frame of the file
      if (t > 0.05) { const e = await lastFrameOf(k); if (e) return e; }
      throw new Error('no frame decoded');
    }
    return f;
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
