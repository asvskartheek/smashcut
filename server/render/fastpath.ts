import { execFileSync } from 'node:child_process';
import type { Item, Project } from '../../shared/types.ts';
import { bin } from '../bin.ts';

/**
 * Export without the browser where the browser adds nothing.
 *
 * The renderer page composites every frame: footage is decoded by ffmpeg, JPEG-encoded, fetched by the page, decoded,
 * composited, captured as a JPEG and decoded again by the segment encoder. For a frame that shows nothing but footage
 * all of that is overhead, and for a frame where clips (titles, lower thirds) sit on top of plain footage the page only
 * needs to draw the clips. So every output frame gets one of three kinds:
 *
 *   direct   only plain footage (no fx, no transform beyond fit, opacity 1) over the background → one ffmpeg process
 *            decodes, places and encodes it; no page at all
 *   overlay  plain footage below, clips (normal blend) above → the page renders just the clips on a transparent
 *            background (PNG with alpha) and ffmpeg lays them over the footage it decodes itself
 *   browser  anything else (effects, images, footage in clips, transforms, blend modes, motion blur, alpha output…)
 *            → the full renderer page, as before
 *
 * Frames pick the same source frame on every path: the newest frame at or before the time, as a <video> and the
 * /api/render/vframe sessions (vframes.ts) do — see pickFrames. Colour goes
 * through the same matrix: the source's own (tagged, or BT.709 for HD / BT.601 for SD when untagged) to BT.709.
 * STUDIO_EXPORT_FASTPATH=0 turns it off (every frame through the page).
 */

export type FrameKind = 'direct' | 'overlay' | 'browser';

/** decoding starts this much before the first needed time, so the frame on screen then is surely decoded (vframes.ts) */
export const PRE_ROLL_S = 0.5;
/**
 * ffmpeg filters turning footage decoded from `ss` into one frame per output frame from source time `t0` on, each the
 * frame a <video> (and a vframe session) shows: the newest one with pts ≤ t (+1e-4 s, the same tie tolerance).
 * Timestamps are shifted so t0 is 0; fps with round=up puts a frame at pts p into slot ceil(p·fps), so slot k holds the
 * newest frame with p ≤ k / fps; start_time=0 pads with the first frame when the source starts later.
 */
export function pickFrames(ss: number, t0: number, fps: number): string {
  return `setpts=PTS+(${(ss - t0 - 1e-4).toFixed(6)})/TB,fps=fps=${fps}:start_time=0:round=up`;
}

export interface FootageSrc { file: string; matrix: string; w: number; h: number; duration: number; fps: number }
export interface FootageUse { item: Item; src: FootageSrc; fit: 'contain' | 'cover' }

const VISUAL = new Set(['video', 'graphics']);
const isImage = (f: string) => /\.(png|jpe?g|webp|gif|svg)$/i.test(f);

const probes = new Map<string, FootageSrc | null>();
/** size, duration, frame rate and colour matrix of a footage file (cached; null if ffprobe cannot read it) */
export function probeFootage(file: string): FootageSrc | null {
  if (probes.has(file)) return probes.get(file)!;
  let out: FootageSrc | null = null;
  try {
    const j = JSON.parse(execFileSync(bin('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,color_space,avg_frame_rate,duration:format=duration', '-of', 'json', file], { timeout: 15_000 }).toString());
    const s = j.streams?.[0];
    if (s?.width && s?.height) {
      const [n, d] = String(s.avg_frame_rate || '0/1').split('/').map(Number);
      out = { file, w: s.width, h: s.height, matrix: colorMatrix(s.color_space, s.height), duration: Number(s.duration || j.format?.duration || 0), fps: d ? n / d : 0 };
    }
  } catch { out = null; }
  probes.set(file, out);
  return out;
}

/** swscale name of the matrix a player uses for this stream: its tag, else BT.709 for HD and BT.601 for SD */
export function colorMatrix(tag: string | undefined, height: number): string {
  switch (tag) {
    case 'bt709': return 'bt709';
    case 'smpte170m': case 'bt470bg': case 'bt601': return 'bt601';
    case 'smpte240m': return 'smpte240m';
    case 'fcc': return 'fcc';
    case 'bt2020nc': case 'bt2020c': return 'bt2020';
    default: return height >= 720 ? 'bt709' : 'bt601';
  }
}

/** #rgb / #rrggbb / a few names → 0xRRGGBB for ffmpeg's color source; null when the background is anything fancier */
export function solidColor(bg: string | undefined): string | null {
  const s = String(bg ?? '#000').trim().toLowerCase();
  const named: Record<string, string> = { black: '000000', white: 'ffffff', '': '000000' };
  if (s in named) return '0x' + named[s];
  let m = /^#([0-9a-f]{3})$/.exec(s);
  if (m) return '0x' + m[1].split('').map((c) => c + c).join('');
  m = /^#([0-9a-f]{6})$/.exec(s);
  if (m) return '0x' + m[1];
  return null;
}

const plainFx = (it: Item) => {
  const fx = it.fx;
  return !fx || (!fx.in?.duration && !fx.out?.duration && !(fx.effects && fx.effects.length) && !fx.mask && (!fx.blend || fx.blend === 'normal'));
};
const plainTransform = (it: Item) => {
  const t = it.transform;
  return !t || ((t.scale == null || t.scale === 1) && !t.x && !t.y && !t.rotate);
};

export interface Planner { kindAt(t: number): FrameKind; footageAt(t: number): FootageUse[] }

/**
 * Classifies frames of a project. `mediaPath` maps an item's media file to its path on disk; `enabled` false makes
 * every frame 'browser'.
 */
export function makePlanner(p: Project, mediaPath: (it: Item) => string | null, enabled: boolean): Planner {
  const bgOk = solidColor(p.background) != null;
  const hidden = new Set(p.tracks.filter((t) => t.hidden).map((t) => t.id));
  // bottom → top, as the Player stacks them (first track = top layer; items in start order within a track)
  const ordered: Item[] = [];
  for (const tr of [...p.tracks].reverse()) {
    if (!VISUAL.has(tr.kind) || hidden.has(tr.id)) continue;
    ordered.push(...p.items.filter((i) => i.track === tr.id && (i.kind === 'clip' || i.kind === 'media' || (i.kind === 'generated' && i.generated?.output))).sort((a, b) => a.start - b.start));
  }
  const footage = new Map<string, FootageUse | null>();
  const footageOf = (it: Item): FootageUse | null => {
    if (footage.has(it.id)) return footage.get(it.id)!;
    let u: FootageUse | null = null;
    if ((it.kind === 'media' || it.kind === 'generated') && plainFx(it) && plainTransform(it) && (it.opacity ?? 1) === 1) {
      const f = mediaPath(it);
      if (f && !isImage(f)) {
        const src = probeFootage(f);
        // the item must start inside the file (past the end a <video> holds the last frame; leave that to the page)
        if (src && src.duration > 0 && it.in < src.duration - 2 / p.fps) u = { item: it, src, fit: it.transform?.fit === 'cover' ? 'cover' : 'contain' };
      }
    }
    footage.set(it.id, u);
    return u;
  };
  const active = (t: number) => ordered.filter((i) => t >= i.start && t < i.start + i.duration);
  return {
    kindAt(t) {
      if (!enabled || !bgOk) return 'browser';
      const layers = active(t);
      let k = 0;
      while (k < layers.length && footageOf(layers[k])) k++;
      if (k === layers.length) return 'direct';
      if (k === 0) return 'browser'; // graphics with no footage under them: the page draws them opaque in one go
      for (let i = k; i < layers.length; i++) {
        const it = layers[i];
        if (it.kind !== 'clip' || (it.fx?.blend && it.fx.blend !== 'normal')) return 'browser';
      }
      return 'overlay';
    },
    footageAt(t) {
      return active(t).map(footageOf).filter((u): u is FootageUse => !!u);
    },
  };
}

/**
 * ffmpeg inputs + filter graph composing the footage of frames [a, b) (project frame numbers, time from + j / fps)
 * over the background. Output label [base], `pix` pixel format (yuv420p, or yuv444p when graphics go on top).
 * `firstInput` is the index of the first footage input (after a pipe input, if any).
 */
export function footageGraph(p: Project, plan: Planner, o: { from: number; a: number; b: number; firstInput: number; pix: 'yuv420p' | 'yuv444p' }): { inputs: string[]; filter: string } {
  const fps = p.fps, W = p.width, H = p.height, n = o.b - o.a;
  // each footage item's run of frames inside the window
  const runs = new Map<string, { use: FootageUse; j0: number; j1: number; z: number }>();
  let z = 0;
  for (let j = o.a; j < o.b; j++) {
    const uses = plan.footageAt(o.from + j / fps);
    for (const u of uses) {
      const r = runs.get(u.item.id);
      if (r) r.j1 = j; else runs.set(u.item.id, { use: u, j0: j, j1: j, z: z++ });
    }
  }
  // stacking order: bottom first, as footageAt lists them (ties keep the first-seen order)
  const order = [...runs.values()].sort((x, y) => {
    const t = o.from + Math.max(x.j0, y.j0) / fps;
    const ids = plan.footageAt(t).map((u) => u.item.id);
    const ix = ids.indexOf(x.use.item.id), iy = ids.indexOf(y.use.item.id);
    return ix >= 0 && iy >= 0 ? ix - iy : x.z - y.z;
  });
  const bg = p.background && p.background !== 'transparent' ? p.background : '#000';
  const chains: string[] = [`color=c=${solidColor(bg) || "0x000000"}:s=${W}x${H}:r=${fps},trim=end_frame=${n},format=rgb24,scale=out_color_matrix=bt709:out_range=tv,format=${o.pix}[b0]`];
  const inputs: string[] = [];
  order.forEach((r, k) => {
    const { item } = r.use;
    const frames = r.j1 - r.j0 + 1;
    const t = o.from + r.j0 / fps;
    const local = item.in + (t - item.start);
    const ss = Math.max(0, local - PRE_ROLL_S);
    inputs.push('-ss', ss.toFixed(6), '-t', (frames / fps + 1 + PRE_ROLL_S).toFixed(3), '-i', r.use.src.file);
    const idx = o.firstInput + k;
    const place = r.use.fit === 'cover'
      ? `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bicubic:in_color_matrix=${r.use.src.matrix}:out_color_matrix=bt709:out_range=tv,crop=${W}:${H}`
      : `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic:in_color_matrix=${r.use.src.matrix}:out_color_matrix=bt709:out_range=tv`;
    // past the end of the file a <video> holds its last frame: clone it for the rest of the run
    chains.push(`[${idx}:v]${pickFrames(ss, local, fps)},${place},format=${o.pix},tpad=stop_mode=clone:stop_duration=${(frames / fps + 1).toFixed(3)},trim=end_frame=${frames},setpts=PTS-STARTPTS+${((r.j0 - o.a) / fps).toFixed(6)}/TB[f${k}]`);
    chains.push(`[b${k}][f${k}]overlay=x=(main_w-overlay_w)/2:y=(main_h-overlay_h)/2:eof_action=pass:format=${o.pix === 'yuv444p' ? 'yuv444' : 'yuv420'}[b${k + 1}]`);
  });
  chains.push(`[b${order.length}]null[base]`);
  return { inputs, filter: chains.join(';') };
}
