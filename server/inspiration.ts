import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Inspiration } from '../shared/types.ts';
import { GALLERY_DIR, HOME_DIR, BASE_URL } from './config.ts';
import { hashDir } from './util.ts';
import { renderLoop } from './gallery.ts';
import { renderClipFrames } from './render/clips.ts';
import { stillPng } from './render/still.ts';

/**
 * Inspiration: the best real-world pieces (studios, launches, films, creators, edits). Each entry is a link, the
 * author and our own breakdown. Two kinds share one list:
 * - featured: ONE line saying what we borrow (`take`), shown by our own mini-scene (gallery/inspiration/<id>/, a clip
 *   like any other) that re-creates just that technique in a neutral style;
 * - the rest of the library: the official cover (downloaded once, cached locally) + the breakdown and techniques.
 * We never ship the works themselves.
 */
const FILE = path.join(GALLERY_DIR, 'inspiration.json');
const DEMOS = path.join(GALLERY_DIR, 'inspiration');
/** folder of an entry's mini-scene (index.html + clip.js + style.css) */
export const inspirationDemoDir = (id: string) => path.join(DEMOS, id);
const hasDemo = (id: string) => /^[\w-]+$/.test(id) && fs.existsSync(path.join(inspirationDemoDir(id), 'index.html'));
const demoPage = (id: string) => `/gallery/inspiration/${id}/index.html`;
/** featured = has a take and our own mini-scene */
export const isFeatured = (x: Inspiration) => !!(x.take && x.demo && hasDemo(x.id));

// the file is read once and again only when it changes (it is ~0.5 MB; every list/search/thumb request used to parse it)
let cache: { mtime: number; all: Inspiration[]; listed: Inspiration[]; byId: Map<string, Inspiration> } | null = null;
function load() {
  let mtime = 0;
  try { mtime = fs.statSync(FILE).mtimeMs; } catch {}
  if (cache && cache.mtime === mtime) return cache;
  let all: Inspiration[] = [];
  try { all = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
  // featured entries first (they show what we take), then the rest in file order
  const listed = [...all.filter(isFeatured), ...all.filter((x) => !isFeatured(x) && x.breakdown && x.url)];
  const byId = new Map<string, Inspiration>();
  for (const x of listed) { byId.set(x.id, x); for (const a of x.aka || []) if (!byId.has(a)) byId.set(a, x); }
  cache = { mtime, all, listed, byId };
  return cache;
}

/** every entry in the file, listed or not (for checks) */
export const allInspiration = (): Inspiration[] => load().all;
/** the collection: featured entries (take + mini-scene) first, then the rest of the library */
export const listInspiration = (): Inspiration[] => load().listed;
/** by id (or an older id of the entry: references saved in projects keep working) */
export const getInspiration = (id: string) => load().byId.get(id);

/**
 * for agents: find pieces to learn from — by words (title, author, take, tags, techniques, breakdown), group
 * (motion / edit) and category. Ranked by how many query words hit; the take, techniques and tags weigh more than the breakdown.
 * Featured entries (with our mini-scene) win ties.
 */
export function searchInspiration(o: { query?: string; group?: string; category?: string; limit?: number }) {
  const words = String(o.query || '').toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter((w) => w.length > 1);
  const scored = listInspiration()
    .filter((x) => (!o.group || (x.group || 'motion') === o.group) && (!o.category || x.category === o.category))
    .map((x, i) => {
      const strong = `${x.title} ${x.by} ${x.take || ''} ${(x.tags || []).join(' ')} ${(x.techniques || []).join(' ')} ${x.category}`.toLowerCase();
      const weak = x.breakdown.toLowerCase();
      const score = words.reduce((n, w) => n + (strong.includes(w) ? 3 : 0) + (weak.includes(w) ? 1 : 0), 0);
      return { x, score: score + (isFeatured(x) ? 0.5 : 0), hit: score > 0, i };
    })
    .filter((r) => !words.length || r.hit)
    .sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.slice(0, Math.min(20, o.limit || 8)).map(({ x }) => ({ id: x.id, group: x.group || 'motion', category: x.category, title: x.title, by: x.by, year: x.year, url: x.url, ...(x.take ? { take: x.take } : {}), techniques: x.techniques, tags: x.tags, breakdown: x.breakdown, ...(isFeatured(x) ? { demo: `gallery/inspiration/${x.id}/clip.js` } : {}) }));
}
export function inspirationCategories() {
  const m = new Map<string, number>();
  for (const x of listInspiration()) { const k = `${x.group || 'motion'}/${x.category}`; m.set(k, (m.get(k) || 0) + 1); }
  return Object.fromEntries([...m.entries()].sort());
}

const coverJobs = new Map<string, Promise<string | null>>();
/** the official cover of a library entry, downloaded once into ~/.smashcut/inspiration (null: none or unreachable) */
function coverThumb(x: Inspiration): Promise<string | null> {
  if (!x.thumb) return Promise.resolve(null);
  const key = crypto.createHash('sha1').update(x.thumb).digest('hex').slice(0, 12);
  const dir = path.join(HOME_DIR, 'inspiration');
  for (const ext of ['jpg', 'png', 'webp', 'gif']) { const f = path.join(dir, `${key}.${ext}`); if (fs.existsSync(f)) return Promise.resolve(f); }
  // a cover that failed recently is not fetched again for a day (CodePen & co refuse; don't hammer them on every scroll)
  const miss = path.join(dir, `${key}.miss`);
  try { if (Date.now() - fs.statSync(miss).mtimeMs < 86400_000) return Promise.resolve(null); } catch {}
  if (coverJobs.has(key)) return coverJobs.get(key)!;
  const p = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    try {
      const res = await fetch(x.thumb!, { headers: { 'user-agent': 'Smashcut (+preview cache)' }, signal: AbortSignal.timeout(15000) });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || !/^image\//.test(ct)) { fs.writeFileSync(miss, String(res.status)); return null; }
      const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : ct.includes('gif') ? 'gif' : 'jpg';
      const f = path.join(dir, `${key}.${ext}`);
      fs.writeFileSync(f + '.tmp', Buffer.from(await res.arrayBuffer()));
      fs.renameSync(f + '.tmp', f);
      return f;
    } catch { try { fs.writeFileSync(miss, 'error'); } catch {} return null; }
  })().finally(() => coverJobs.delete(key));
  coverJobs.set(key, p);
  return p;
}

/** cache key of a mini-scene: its files + how it is shown */
const kitHash = () => ['_kit.css', '_kit.js'].map((f) => { try { const st = fs.statSync(path.join(DEMOS, f)); return `${st.size}-${Math.round(st.mtimeMs)}`; } catch { return ''; } }).join('|');
const demoKey = (x: Inspiration) => hashDir(inspirationDemoDir(x.id), JSON.stringify(x.demo) + kitHash());

const stillJobs = new Map<string, Promise<string | null>>();
/**
 * the still of an entry: for a featured one the frame of our mini-scene that shows the borrowed technique best
 * (demo.poster), cached in ~/.smashcut/thumbs; for the rest the official cover
 */
export function inspirationThumb(id: string): Promise<string | null> {
  const x = getInspiration(id);
  if (!x) return Promise.resolve(null);
  if (!isFeatured(x) || !x.demo) return coverThumb(x);
  const out = path.join(HOME_DIR, 'thumbs', `inspiration-${id}-${demoKey(x)}.png`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (stillJobs.has(out)) return stillJobs.get(out)!;
  const p = (async () => {
    try {
      const d = x.demo!.loop || 4;
      const input = { width: 1920, height: 1080, fps: 30, duration: d, timing: false };
      const r = await renderClipFrames(`${BASE_URL}${demoPage(x.id)}#${encodeURIComponent(JSON.stringify(input))}`, { width: 1920, height: 1080 }, [Math.min(x.demo!.poster, d)], { scale: 0.5 });
      // a mini-scene that throws is not a preview: no still, the entry shows as broken (and the smoke test fails)
      if (!r.frames[0] || r.errors.length) { console.error('inspiration still', id, r.errors.join('; ') || 'no frame'); return null; }
      const png = await stillPng(r.frames[0], 656);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, png);
      return out;
    } catch (e) { console.error('inspiration still', id, (e as Error).message); return null; }
  })().finally(() => stillJobs.delete(out));
  stillJobs.set(out, p);
  return p;
}

/** where the looping preview of a moving mini-scene lives (null: the entry is a still — nothing moves in what we take) */
export function inspirationPreviewPath(id: string): string | null {
  const x = getInspiration(id);
  return x && isFeatured(x) && x.demo?.loop ? path.join(HOME_DIR, 'previews', `inspiration-${x.id}-${demoKey(x)}.mp4`) : null;
}
/** render the loop (whole mini-scene, start to end, so it loops seamlessly); queued with the technique previews */
export function inspirationPreview(id: string, front = false): Promise<string | null> {
  const x = getInspiration(id), out = inspirationPreviewPath(id);
  if (!x || !out) return Promise.resolve(null);
  return renderLoop(out, demoPage(x.id), { duration: x.demo!.loop! }, front);
}
