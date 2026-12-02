import { useEffect, useRef, useState } from 'react';
import type { ExportJob } from '../../../shared/types';
import { t } from '../i18n';

/** "45 s", "3 min 05 s", "1 h 12 min" */
export function fmtDuration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t('{s} s', { s });
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return t('{m} min {s} s', { m, s: String(r).padStart(2, '0') });
  return t('{h} h {m} min', { h: Math.floor(m / 60), m: m % 60 });
}

/**
 * Live view of a running export: ticks every 250 ms between server updates so the countdown and the bar move
 * continuously. The bar is extrapolated from the last reported progress toward the estimated finish, but never
 * runs more than a few percent ahead of what the server has confirmed.
 */
export function useExportClock(job: ExportJob | undefined) {
  const [now, setNow] = useState(Date.now());
  const last = useRef<{ p: number; at: number }>({ p: 0, at: Date.now() });
  if (job && job.progress !== last.current.p) last.current = { p: job.progress, at: Date.now() };
  const running = job?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [running]);
  if (!job) return null;
  if (!running) return { progress: job.progress, remainingMs: undefined, elapsedMs: undefined, doneAt: undefined };
  const { p, at } = last.current;
  let progress = p;
  if (job.etaAt && job.etaAt > at) progress = Math.min(p + 0.03, 0.995, p + ((1 - p) * (now - at)) / (job.etaAt - at));
  return {
    progress,
    remainingMs: job.etaAt ? Math.max(0, job.etaAt - now) : undefined,
    elapsedMs: job.startedAt ? now - job.startedAt : undefined,
    doneAt: job.etaAt,
  };
}

/** progress bar + "1 min 12 s left · done at 14:32 · 0:41 elapsed" under it */
export function ExportProgress({ job }: { job: ExportJob }) {
  const c = useExportClock(job)!;
  const running = job.status === 'running';
  return (
    <>
      <div className="progress"><div style={{ width: `${c.progress * 100}%` }} /></div>
      {running && (
        <div className="row between xsmall muted export-eta">
          <span>{c.remainingMs != null
            ? (c.remainingMs < 1500 ? t('finishing…') : t('{d} left', { d: fmtDuration(c.remainingMs) }))
            : t('estimating time left…')}</span>
          <span className="mono">
            {c.doneAt ? t('done at {time}', { time: new Date(c.doneAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }) + ' · ' : ''}
            {c.elapsedMs != null ? t('{d} elapsed', { d: fmtDuration(c.elapsedMs) }) : ''}
          </span>
        </div>
      )}
    </>
  );
}

/** the compact pill in the top bar: bar + "Export 42% · 1 min 12 s" */
export function ExportPill({ job, onClick }: { job: ExportJob; onClick: () => void }) {
  const c = useExportClock(job)!;
  const pct = Math.round(c.progress * 100);
  return (
    <button className="tb-progress" onClick={onClick} title={t('Export')}>
      <div style={{ width: `${c.progress * 100}%` }} />
      <span>{t('Export {p}%', { p: pct })}{c.remainingMs != null && c.remainingMs >= 1500 ? ` · ${fmtDuration(c.remainingMs)}` : ''}</span>
    </button>
  );
}
