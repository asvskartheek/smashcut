import { useEffect } from 'react';
import { getState, togglePlay, pause, seek, skip, fastForward, setRate, projectEnd, time } from './store';

/**
 * Playback keys, in every editor view (story, edit, board):
 *   Space play/pause · → / ← jump 10 s · ⇧→ / ⇧← jump 20 s · . / , one frame · Alt+→ / Alt+← one frame
 *   L fast forward (1.5× → 2× → 4× → 8×) · K pause at normal speed · J back 10 s · Home / End
 */
export function useTransportKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable) return;
      if (e.metaKey || e.ctrlKey) return;
      const st = getState();
      if (st.screen !== 'editor' || !st.project || st.libraryOpen || st.dialog || st.lightbox || st.prompter) return; // modals own the keyboard
      const fps = st.project.fps || 30;
      const frame = (n: number) => seek(Math.max(0, Math.min(projectEnd(st.project!), time.get() + n / fps)));
      const k = e.key;
      if (e.code === 'Space') {
        if (st.view === 'board') return; // space pans the board
        e.preventDefault(); togglePlay();
      } else if (k === 'ArrowRight' || k === 'ArrowLeft') {
        e.preventDefault();
        const dir = k === 'ArrowRight' ? 1 : -1;
        if (e.altKey) frame(dir); else skip(dir * (e.shiftKey ? 20 : 10));
      } else if (k === '.' || k === '>') { e.preventDefault(); frame(1); }
      else if (k === ',' || k === '<') { e.preventDefault(); frame(-1); }
      else if (k.toLowerCase() === 'l' && !e.altKey) { e.preventDefault(); fastForward(); }
      else if (k.toLowerCase() === 'k' && !e.altKey) { e.preventDefault(); pause(); setRate(1); }
      else if (k.toLowerCase() === 'j' && !e.altKey) { e.preventDefault(); skip(-10); }
      else if (k === 'Home') { e.preventDefault(); seek(0); }
      else if (k === 'End') { e.preventDefault(); seek(projectEnd(st.project)); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
