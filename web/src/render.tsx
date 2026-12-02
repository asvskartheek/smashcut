// Headless frame renderer: the editor's own Player composes every export / agent / board frame.
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import './styles.css';
import type { Project, ClipInfo, MusicInfo, MediaInfo } from '../../shared/types';
import { Player, renderSync, clipReady, type RenderFrames, type HoleInfo } from './components/Player';
import { setState, time } from './store';

interface Manifest { project: Project; frames: RenderFrames; transparent?: boolean; clips: ClipInfo[]; music: MusicInfo[]; media: MediaInfo[] }

declare global { interface Window { __render: { ready: Promise<void>; seek: (t: number, o?: { hole?: boolean }) => Promise<HoleInfo | null>; errors: string[] } } }

const errors: string[] = [];
let bg = '';
window.addEventListener('error', (e) => errors.push(e.message));

async function boot() {
  const id = new URLSearchParams(location.search).get('m');
  const m: Manifest = await (await fetch(`/api/render/manifest/${id}`)).json();
  renderSync.enabled = true;
  setState({ project: m.project, clips: m.clips, music: m.music, media: m.media, playing: false });
  const project = m.transparent ? { ...m.project, background: 'transparent' } : m.project;
  // the app stylesheet paints the body — the renderer must stay transparent (alpha exports, overlays)
  for (const el of [document.documentElement, document.body]) el.style.background = 'transparent';
  document.body.style.width = project.width + 'px';
  document.body.style.height = project.height + 'px';
  bg = project.background;
  flushSync(() => createRoot(document.getElementById('root')!).render(<Player project={project} frames={m.frames} renderMode />));
  await document.fonts.ready;
  // every clip on the timeline must have booted before the first frame
  await Promise.race([Promise.all([...clipReady.values()]), new Promise((r) => setTimeout(r, 20000))]);
}

const ready = boot();
window.__render = {
  ready,
  errors,
  async seek(t: number, o: { hole?: boolean } = {}) {
    await ready;
    renderSync.waits = [];
    renderSync.allowHole = !!o.hole;
    renderSync.holes = [];
    renderSync.why = [];
    time.set(t);
    await Promise.all(renderSync.waits);
    // footage hole: the bottom clip hid its full-frame video; the frame is captured with alpha (no background) and
    // the export lays it over the footage it decodes itself
    const hole = renderSync.holes.length === 1 ? renderSync.holes[0] : null;
    const frame = document.querySelector<HTMLElement>('.player-frame');
    if (frame) frame.style.background = hole ? 'transparent' : bg;
    // one animation frame so style, layout and every layer (iframes included) are committed; the capture itself then
    // forces a fresh compositor frame (two frames here cost ~10 ms per frame and changed nothing in the stress test)
    const rafs = Number(new URLSearchParams(location.search).get('raf') ?? 1);
    for (let i = 0; i < rafs; i++) await new Promise((r) => requestAnimationFrame(r));
    (window as any).__holeWhy = renderSync.why.join(',');
    return hole;
  },
};
