import { useEffect, useRef } from 'react';
import type { Project } from '../../../shared/types';
import { useStore, actions, seek, skip, time, togglePlay, projectEnd, fmtTime, setState } from '../store';
import { SpeedButton } from './Viewer';
import { t } from '../i18n';
import { Icon } from './Icon';
import { statusTone, statusLabel } from '../sceneStatus';
import { useSceneAgents } from './Storyboard';

/**
 * The collapsed timeline: transport + one lane of scenes coloured by status. Drag anywhere on the lane to scrub;
 * a click puts the playhead where you clicked and selects that scene (⇧/⌘ adds to the selection); double-click jumps
 * to the scene's start. ⇧T or the button expands the full timeline.
 */
export function SceneStrip({ project }: { project: Project }) {
  const scenes = useStore((s) => s.script.scenes);
  const sel = useStore((s) => s.sceneSelection);
  const playing = useStore((s) => s.playing);
  const editView = useStore((s) => s.view === 'edit');
  const agents = useSceneAgents();
  const end = Math.max(projectEnd(project), ...scenes.map((s) => s.start + s.duration), 1);
  const head = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const lane = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const upd = (tt: number) => {
      if (head.current) head.current.style.left = `${(tt / end) * 100}%`;
      if (clock.current) clock.current.textContent = `${fmtTime(tt, project.fps)} / ${fmtTime(end, project.fps)}`;
    };
    upd(time.get());
    return time.sub(upd);
  }, [end, project.fps]);
  // drag on the lane (over scenes too) scrubs; a click without movement on a scene still selects it
  const dragged = useRef(false);
  const tAt = (x: number) => { const r = lane.current!.getBoundingClientRect(); return Math.max(0, Math.min(end, ((x - r.left) / r.width) * end)); };
  const scrub = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const x0 = e.clientX;
    dragged.current = false;
    // the playhead goes exactly where you press — on a scene too (it used to jump to the scene's start)
    seek(tAt(x0));
    const move = (ev: PointerEvent) => {
      if (!dragged.current && Math.abs(ev.clientX - x0) < 4) return;
      dragged.current = true;
      document.body.classList.add('scrubbing');
      seek(tAt(ev.clientX));
    };
    const up = () => { window.removeEventListener('pointermove', move); document.body.classList.remove('scrubbing'); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  };
  return (
    <div className="strip">
      {!editView && <button className="icon-btn skip-btn" title={t('Back 10 s (←) · 20 s (⇧←)')} onClick={(e) => skip(e.shiftKey ? -20 : -10)}><Icon name="skipBack" size={12} /><span>10</span></button>}
      <button className="strip-play" onClick={togglePlay} aria-label={playing ? t('Pause') : t('Play')}><Icon name={playing ? 'pause' : 'play'} size={13} /></button>
      {/* the edit view has these under the preview */}
      {!editView && <><button className="icon-btn skip-btn" title={t('Forward 10 s (→) · 20 s (⇧→)')} onClick={(e) => skip(e.shiftKey ? 20 : 10)}><span>10</span><Icon name="stepFwd" size={12} /></button>
      <SpeedButton /></>}
      <span ref={clock} className="mono strip-clock" />
      <div className="strip-lane" ref={lane} onPointerDown={scrub}>
        {scenes.length ? scenes.map((sc, i) => (
          <button key={sc.id} className={`strip-scene tone-${statusTone(sc)}${sel.includes(sc.id) ? ' sel' : ''}${agents[sc.id] ? ' live' : ''}`}
            style={{ left: `${(sc.start / end) * 100}%`, width: `${(sc.duration / end) * 100}%` }}
            title={`${i + 1} · ${sc.title} — ${statusLabel(sc)}`}
            onClick={(e) => { if (dragged.current) return; actions.selectScene(sc.id, e.shiftKey || e.metaKey || e.ctrlKey); }}
            onDoubleClick={() => seek(sc.start + 0.001)}>
            <span className="ellipsis">{i + 1} · {sc.title}</span>
          </button>
        )) : <div className="strip-empty">{t('No scenes yet — the timeline shows the edit itself')}</div>}
        <div className="strip-head" ref={head} />
      </div>
      <button className="btn xs ghost" onClick={() => actions.setTimelineOpen(true)} title={t('Expand to the full timeline (⇧T)')}><Icon name="layers" size={12} /> {t('Timeline')}</button>
    </div>
  );
}

/** ⇧T toggles the full timeline */
export function useTimelineHotkey() {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select, [contenteditable]')) return;
      if (e.shiftKey && e.key.toLowerCase() === 't' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); const open = !(document.body.dataset.tl === '1'); actions.setTimelineOpen(open); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  const open = useStore((s) => s.timelineOpen);
  useEffect(() => { document.body.dataset.tl = open ? '1' : '0'; }, [open]);
  void setState;
}
