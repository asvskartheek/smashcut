import fs from 'node:fs';
import path from 'node:path';
import type { GalleryItem, PackageManifest } from '../shared/types.ts';
import { spawn } from 'node:child_process';
import { resolveCmd } from './bin.ts';
import { GALLERY_DIR, LIBRARY_DIR, HOME_DIR, BASE_URL } from './config.ts';
import { cur } from './project.ts';
import { copyDir, readJson, writeJson, hashDir, slug } from './util.ts';
import { renderClipFrames } from './render/clips.ts';
import { renderLoad } from './render/browser.ts';
import { stillPng } from './render/still.ts';

const roots = { builtin: GALLERY_DIR, library: LIBRARY_DIR } as const;
type Origin = keyof typeof roots;
const urlBase = { builtin: '/gallery', library: '/library' } as const;

export function listGallery(): GalleryItem[] {
  const out: GalleryItem[] = [];
  for (const origin of Object.keys(roots) as Origin[]) {
    // kits3d: ready-made Three.js studio starters (clips like any other, shown as "3D kits")
    for (const kind of ['clips', 'kits3d', 'music'] as const) {
      const base = path.join(roots[origin], kind);
      if (!fs.existsSync(base)) continue;
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const dir = path.join(base, e.name);
        const m = readJson<Partial<PackageManifest>>(path.join(dir, 'manifest.json'), {});
        if (kind !== 'music' && !fs.existsSync(path.join(dir, 'index.html'))) continue;
        if (kind === 'music' && !fs.existsSync(path.join(dir, 'score.js'))) continue;
        out.push({
          id: e.name, kind: kind === 'music' ? 'music' : 'clip', name: m.name || e.name, description: m.description, category: m.category || (kind === 'music' ? 'music' : kind === 'kits3d' ? '3d-kit' : 'other'),
          tags: m.tags || [], duration: m.duration, origin,
          url: kind !== 'music' ? `${urlBase[origin]}/${kind}/${e.name}/index.html` : `${urlBase[origin]}/music/${e.name}/score.js`,
          thumb: kind !== 'music' ? `/api/gallery/thumb/${origin}/${e.name}` : undefined,
        });
      }
    }
  }
  return out;
}

/** folder of a clip package: clips/<id>, or kits3d/<id> for the 3D studio starters */
function clipFolder(origin: Origin, id: string) {
  return !fs.existsSync(path.join(roots[origin], 'clips', id)) && fs.existsSync(path.join(roots[origin], 'kits3d', id)) ? 'kits3d' : 'clips';
}
export function packageDir(origin: Origin, kind: 'clip' | 'music', id: string) {
  return path.join(roots[origin], kind === 'clip' ? clipFolder(origin, id) : 'music', id);
}
/** URL of a clip package's page */
const clipPage = (origin: Origin, id: string) => `${urlBase[origin]}/${clipFolder(origin, id)}/${id}/index.html`;

const thumbJobs = new Map<string, Promise<string>>();
export function galleryThumb(origin: Origin, id: string): Promise<string> {
  const dir = packageDir(origin, 'clip', id);
  const h = hashDir(dir);
  const out = path.join(HOME_DIR, 'thumbs', `${origin}-${id}-${h}.png`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  const key = out;
  if (thumbJobs.has(key)) return thumbJobs.get(key)!;
  const p = (async () => {
    const m = readJson<Partial<PackageManifest>>(path.join(dir, 'manifest.json'), {});
    const d = m.duration || 5;
    const input = { width: 1920, height: 1080, fps: 30, duration: d, timing: false };
    const url = `${BASE_URL}${clipPage(origin, id)}#${encodeURIComponent(JSON.stringify(input))}`;
    const r = await renderClipFrames(url, { width: 1920, height: 1080 }, [d * 0.55], { scale: 0.5 });
    const png = await stillPng(r.frames[0], 480);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, png);
    return out;
  })().finally(() => thumbJobs.delete(key));
  thumbJobs.set(key, p);
  return p;
}

/**
 * Looping preview video of a technique (for the live gallery grid): ≤5 s at 20 fps, 640 px wide, H.264.
 * Rendered once per clip version and cached in ~/.smashcut/previews; generated one at a time.
 */
type PreviewJob = { out: string; run: () => Promise<void>; drop: () => void };
const previewQueue: PreviewJob[] = [];
const previewJobs = new Map<string, Promise<string>>();
/** when a preview was last asked for: tiles on screen ask every few seconds; a tile scrolled away (or a closed tab) stops asking */
const wantedAt = new Map<string, number>();
const WANT_MS = 7_000;
let previewBusy = false;
let pumpTimer: NodeJS.Timeout | null = null;
function pumpPreviews() {
  if (previewBusy || pumpTimer || !previewQueue.length) return;
  // previews are background work: they wait while exports, agent checks or the player's frames are rendering
  if (renderLoad() > 0) { pumpTimer = setTimeout(() => { pumpTimer = null; pumpPreviews(); }, 1500); return; }
  const next = previewQueue.shift()!;
  // nobody is looking at it any more: don't spend a minute of CPU on it (it is rendered when asked again)
  if (Date.now() - (wantedAt.get(next.out) || 0) > WANT_MS) { next.drop(); pumpPreviews(); return; }
  previewBusy = true;
  next.run().finally(() => { previewBusy = false; pumpPreviews(); });
}
export function previewPath(origin: Origin, id: string) {
  const dir = packageDir(origin, 'clip', id);
  return path.join(HOME_DIR, 'previews', `${origin}-${id}-${hashDir(dir)}.mp4`);
}
export function galleryPreview(origin: Origin, id: string, front = false): Promise<string> {
  const out = previewPath(origin, id);
  const m = readJson<Partial<PackageManifest>>(path.join(packageDir(origin, 'clip', id), 'manifest.json'), {});
  const d = m.duration || 5;
  const len = Math.min(d, 5);
  // the most lively stretch: start a little in so entrances are visible, end before long holds
  return renderLoop(out, clipPage(origin, id), { duration: d, from: Math.max(0, Math.min(d - len, d * 0.05)), length: len }, front);
}
/**
 * Render a clip page into a small looping H.264 video (640 px wide, 20 fps, no sound) — once per output file,
 * one render at a time. Shared by the technique previews and the inspiration mini-scenes.
 */
export function renderLoop(out: string, page: string, o: { duration: number; from?: number; length?: number }, front = false): Promise<string> {
  if (fs.existsSync(out)) return Promise.resolve(out);
  wantedAt.set(out, Date.now());
  if (previewJobs.has(out)) {
    // asked again while queued: move it to the front
    const i = previewQueue.findIndex((j) => j.out === out);
    if (front && i > 0) previewQueue.unshift(...previewQueue.splice(i, 1));
    return previewJobs.get(out)!;
  }
  const p = new Promise<string>((resolve, reject) => {
    const run = async () => {
      try {
        // 20 fps is smooth enough for a 300 px tile and costs a sixth less than 24
        const d = o.duration, fps = 20;
        const len = Math.min(o.length ?? d, d);
        const input = { width: 1920, height: 1080, fps: 30, duration: d, timing: false };
        const url = `${BASE_URL}${page}#${encodeURIComponent(JSON.stringify(input))}`;
        const t0 = o.from ?? 0;
        const times = Array.from({ length: Math.round(len * fps) }, (_, k) => t0 + k / fps);
        // captured straight at 640×360 as JPEG: a ninth of the pixels to encode, move and write
        const r = await renderClipFrames(url, { width: 1920, height: 1080 }, times, { scale: 1 / 3, jpeg: 85 });
        fs.mkdirSync(path.dirname(out), { recursive: true });
        // frames go to ffmpeg through a pipe (no temp files); two threads: a background preview must not take every core
        await new Promise<void>((res, rej) => {
          const ff = spawn(resolveCmd('ffmpeg'), ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-i', '-', '-vf', 'scale=640:-2:flags=bicubic,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-threads', '2', '-movflags', '+faststart', '-an', out + '.tmp.mp4'], { stdio: ['pipe', 'ignore', 'pipe'] });
          let err = '';
          ff.stderr.on('data', (c) => { err += c; });
          ff.on('error', rej);
          ff.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg ${code}: ${err.slice(-400)}`))));
          ff.stdin.on('error', () => {});
          for (const f of r.frames) ff.stdin.write(f);
          ff.stdin.end();
        });
        fs.renameSync(out + '.tmp.mp4', out);
        resolve(out);
      } catch (e) { fs.rmSync(out + '.tmp.mp4', { force: true }); reject(e); } finally { previewJobs.delete(out); }
    };
    const drop = () => { previewJobs.delete(out); reject(new Error('preview no longer wanted')); };
    const job = { out, run, drop };
    if (front) previewQueue.unshift(job); else previewQueue.push(job);
    pumpPreviews();
  });
  previewJobs.set(out, p);
  p.catch(() => {});
  return p;
}
function uniqueId(base: string, exists: (id: string) => boolean) {
  let id = slug(base);
  let n = 2;
  while (exists(id)) id = `${slug(base)}-${n++}`;
  return id;
}

/** copy a gallery/library package into the project; returns the new id */
export function useTemplate(origin: Origin, kind: 'clip' | 'music', id: string, newId?: string) {
  const store = cur();
  const src = packageDir(origin, kind, id);
  if (!fs.existsSync(src)) throw new Error(`template not found: ${origin}/${kind}/${id}`);
  const folder = kind === 'clip' ? 'clips' : 'music';
  const target = uniqueId(newId || id, (x) => fs.existsSync(store.p(folder, x)));
  copyDir(src, store.p(folder, target));
  const mf = store.p(folder, target, 'manifest.json');
  const m = readJson<PackageManifest>(mf, { id: target, kind, name: target } as PackageManifest);
  writeJson(mf, { ...m, id: target, source: `${origin}:${id}` });
  return target;
}

/** save a project clip/music into ~/.smashcut/library */
export function saveToLibrary(kind: 'clip' | 'music', id: string, name?: string) {
  const store = cur();
  const folder = kind === 'clip' ? 'clips' : 'music';
  const src = store.p(folder, id);
  const dst = path.join(LIBRARY_DIR, folder, id);
  fs.rmSync(dst, { recursive: true, force: true });
  copyDir(src, dst);
  const mf = path.join(dst, 'manifest.json');
  const m = readJson<PackageManifest>(mf, { id, kind, name: id } as PackageManifest);
  writeJson(mf, { ...m, id, kind, name: name || m.name || id });
  return { origin: 'library', id };
}

export function deleteFromLibrary(kind: 'clip' | 'music', id: string) {
  fs.rmSync(path.join(LIBRARY_DIR, kind === 'clip' ? 'clips' : 'music', id), { recursive: true, force: true });
}
