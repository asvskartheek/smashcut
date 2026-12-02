import { spawn } from 'node:child_process';
import { bin } from '../bin.ts';

/**
 * H.264 encoder for export segments.
 *
 * The segment encoders used to run x264 `-preset slow` single-threaded: ~5 fps on noisy 1080p footage, slower than
 * the renderer page feeding it, so every page spent ~60 % of its time blocked on the encoder pipe and x264 was ~75 %
 * of the export's CPU. `veryfast` encodes ~4× faster at the same CRF for a negligible quality change (SSIM 0.9927 →
 * 0.9913 on grainy footage, 0.9979 → 0.9970 on clean graphics; the frames already went through two JPEG steps).
 * A hardware encoder (VideoToolbox on a Mac, NVENC on NVIDIA) takes the encode off the CPU entirely; it is probed
 * once with a tiny test encode and used only when that works. If it fails mid-export the segment retries on x264.
 *
 * STUDIO_ENCODER=auto|x264|videotoolbox|nvenc picks one explicitly; STUDIO_X264_PRESET overrides the x264 preset.
 */
export type H264Encoder = 'x264' | 'videotoolbox' | 'nvenc';
export type Quality = 'high' | 'standard' | 'small';

const CRF: Record<Quality, number> = { high: 15, standard: 19, small: 26 };
// `small` cares about file size: a slower preset compresses noticeably better at high CRF
const X264_PRESET: Record<Quality, string> = { high: 'faster', standard: 'veryfast', small: 'faster' };
/** bits per pixel per frame for bitrate-driven hardware encoders (1080p30: high ≈ 15.5, standard ≈ 10, small ≈ 4.4 Mbit/s) */
const HW_BPP: Record<Quality, number> = { high: 0.25, standard: 0.16, small: 0.07 };

export function h264Args(enc: H264Encoder, quality: Quality, size: { w: number; h: number; fps: number }): string[] {
  if (enc === 'videotoolbox') {
    const br = Math.round(HW_BPP[quality] * size.w * size.h * size.fps / 1000);
    return ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-b:v', `${br}k`, '-maxrate', `${Math.round(br * 1.5)}k`, '-bufsize', `${br * 2}k`, '-allow_sw', '1', '-realtime', '0'];
  }
  if (enc === 'nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(CRF[quality] + 2), '-b:v', '0', '-profile:v', 'high'];
  }
  const preset = process.env.STUDIO_X264_PRESET || X264_PRESET[quality];
  // one thread and a short lookahead: an encoder only has to keep up with one renderer page (~235 MB at 1080p)
  return ['-c:v', 'libx264', '-preset', preset, '-crf', String(CRF[quality]), '-profile:v', 'high', '-threads', '1', '-x264-params', 'rc-lookahead=10'];
}

function probe(enc: H264Encoder): Promise<boolean> {
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=0.5', '-vf', 'format=yuv420p', ...h264Args(enc, 'standard', { w: 640, h: 360, fps: 30 }), '-f', 'null', '-'];
    let done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; resolve(ok); } };
    try {
      const p = spawn(bin('ffmpeg'), args, { stdio: ['ignore', 'ignore', 'ignore'] });
      const timer = setTimeout(() => { p.kill('SIGKILL'); finish(false); }, 15_000);
      p.on('error', () => { clearTimeout(timer); finish(false); });
      p.on('close', (code) => { clearTimeout(timer); finish(code === 0); });
    } catch { finish(false); }
  });
}

let picked: Promise<H264Encoder> | null = null;
/** the H.264 encoder exports use on this machine (probed once) */
export function pickH264(): Promise<H264Encoder> {
  if (picked) return picked;
  picked = (async () => {
    const want = (process.env.STUDIO_ENCODER || 'auto').toLowerCase();
    if (want === 'x264' || want === 'libx264' || want === 'cpu') return 'x264';
    const candidates: H264Encoder[] = want === 'videotoolbox' || want === 'nvenc' ? [want]
      : process.platform === 'darwin' ? ['videotoolbox'] : process.platform === 'win32' || process.platform === 'linux' ? ['nvenc'] : [];
    for (const c of candidates) {
      if (await probe(c)) { console.log(`  export: hardware H.264 encoder ${c}`); return c; }
    }
    return 'x264';
  })();
  return picked;
}
