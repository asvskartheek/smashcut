/**
 * Preload server-rendered thumbnails (storyboard / board frames) at most 2 at a time.
 * Each one is a composite rendered on demand and its request stays open until the render is done; a browser opens
 * only 6 connections per host, so 13 scene thumbnails requested at once took all of them and every other request
 * of the editor — fonts, clips, the video and audio of the preview — waited behind them.
 */
const MAX = 2;
let active = 0;
const queue: { src: string; done: (ok: boolean) => void; cancelled: boolean }[] = [];
function pump() {
  while (active < MAX && queue.length) {
    const job = queue.shift()!;
    if (job.cancelled) continue;
    active++;
    const img = new Image();
    const end = (ok: boolean) => { img.onload = img.onerror = null; active--; job.done(ok); pump(); };
    img.onload = () => end(true);
    img.onerror = () => end(false);
    img.src = job.src;
  }
}
/** load `src` into the browser cache; `onLoad` runs when it is ready. Returns a cancel function (unmount / newer src). */
export function loadThumb(src: string, onLoad: () => void, onError?: () => void): () => void {
  const job = { src, cancelled: false, done: (ok: boolean) => { if (job.cancelled) return; if (ok) onLoad(); else onError?.(); } };
  queue.push(job);
  pump();
  return () => { job.cancelled = true; };
}
