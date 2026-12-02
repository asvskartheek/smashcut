import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Settings } from '../shared/types.ts';

/** package root: the nearest dir with our package.json — works from source (server/config.ts) and from the bundle (dist/server/*.js) */
function findRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (let d = here; ; d = path.dirname(d)) {
    try { if (JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).name && ['smashcut-studio', 'agent-videostudio'].includes(JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).name)) return d; } catch {}
    if (path.dirname(d) === d) return path.resolve(here, '..');
  }
}
export const ROOT = findRoot();
/** directory of an installed npm package (looks in ROOT/node_modules and every parent node_modules, so hoisted installs work) */
export function moduleDir(name: string): string {
  for (let d = ROOT; ; d = path.dirname(d)) {
    const p = path.join(d, 'node_modules', name);
    if (fs.existsSync(path.join(p, 'package.json'))) return p;
    if (path.dirname(d) === d) return path.join(ROOT, 'node_modules', name);
  }
}
export const RUNTIME_DIR = path.join(ROOT, 'runtime');
export const GALLERY_DIR = path.join(ROOT, 'gallery');
export const SKILLS_DIR = path.join(ROOT, 'skills');
export const WEB_DIST = process.env.STUDIO_WEB_DIST ? path.resolve(process.env.STUDIO_WEB_DIST) : path.join(ROOT, 'web', 'dist');
export const MCP_STDIO = path.join(ROOT, 'server', 'mcp', 'stdio.mjs');
/** ~/.smashcut (an existing ~/.agent-videostudio from before the rename keeps being used) */
const legacyOr = (fresh: string, legacy: string) => (!fs.existsSync(fresh) && fs.existsSync(legacy) ? legacy : fresh);
export const HOME_DIR = process.env.STUDIO_HOME || legacyOr(path.join(os.homedir(), '.smashcut'), path.join(os.homedir(), '.agent-videostudio'));
export const LIBRARY_DIR = path.join(HOME_DIR, 'library');
export const USER_SKILLS_DIR = path.join(HOME_DIR, 'skills');
export const PROJECTS_DIR = process.env.STUDIO_PROJECTS || legacyOr(path.join(os.homedir(), 'Smashcut'), path.join(os.homedir(), 'AgentVideoStudio'));
export const PORT = Number(process.env.STUDIO_PORT || 4317);
export const HOST = process.env.STUDIO_HOST || '127.0.0.1';
export const BASE_URL = `http://127.0.0.1:${PORT}`;
export const BROWSERS_DIR = path.join(HOME_DIR, 'browsers');

for (const d of [HOME_DIR, LIBRARY_DIR, path.join(LIBRARY_DIR, 'clips'), path.join(LIBRARY_DIR, 'music'), USER_SKILLS_DIR, PROJECTS_DIR]) fs.mkdirSync(d, { recursive: true });

const SETTINGS_FILE = path.join(HOME_DIR, 'settings.json');
// defaults sized to the machine's memory, not just its cores: every render page is a Chromium renderer at full HD
// (~150–300 MB) and every agent a CLI process (~200–400 MB) — 6 pages + 3 agents swapped an 8 GB laptop to a crawl
const MEM_GB = os.totalmem() / 2 ** 30;
const DEFAULT_SETTINGS: Settings = {
  defaultAgent: 'claude',
  permissionMode: 'auto',
  parallelTasks: MEM_GB <= 9 ? 2 : 3,
  subagents: true,
  maxSubagents: MEM_GB <= 9 ? 2 : 3,
  // export pages: ~0.6–0.8 GB each with their encoder (measured with scripts/export-stress.mjs), one core each plus the
  // encoders' share; 8 GB / 8 cores (M2 Air) → 3, 16 GB → 6. An export holds extra pages back while free memory is low.
  renderWorkers: Math.max(1, Math.min(6, os.cpus().length - 1, Math.floor((MEM_GB - 2) / 2))),
  transcribeModel: 'Xenova/whisper-base',
};
// settings are read on hot paths (every render page, every agent step): parse the file only when it changed
let settingsCache: { mtime: number; s: Settings } | null = null;
export function getSettings(): Settings {
  let mtime = -1;
  try { mtime = fs.statSync(SETTINGS_FILE).mtimeMs; } catch {}
  if (settingsCache && settingsCache.mtime === mtime) return { ...settingsCache.s };
  let s: Settings;
  try {
    s = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
    if (!['auto', 'acceptEdits', 'bypassPermissions'].includes(s.permissionMode)) s.permissionMode = 'auto';
  } catch { s = { ...DEFAULT_SETTINGS }; }
  settingsCache = { mtime, s };
  return { ...s };
}
export function saveSettings(s: Partial<Settings>) {
  const next = { ...getSettings(), ...s };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2));
  settingsCache = null;
  return next;
}

const RECENTS_FILE = path.join(HOME_DIR, 'recent.json');
export function getRecents(): string[] {
  try { return JSON.parse(fs.readFileSync(RECENTS_FILE, 'utf8')).filter((p: string) => fs.existsSync(path.join(p, 'project.json'))); } catch { return []; }
}
export function dropRecent(dir: string) {
  try { fs.writeFileSync(RECENTS_FILE, JSON.stringify(getRecents().filter((d) => d !== dir), null, 2)); } catch { /* ignore */ }
}
export function pushRecent(dir: string) {
  const list = [dir, ...getRecents().filter((d) => d !== dir)].slice(0, 12);
  fs.writeFileSync(RECENTS_FILE, JSON.stringify(list, null, 2));
}

/** settings fields holding secrets: stored locally, never sent to the UI in clear (masked '••••' + last 4) */
export const SECRET_KEYS = ['elevenlabsKey', 'falKey', 'runwayKey', 'replicateKey', 'openaiKey', 'googleKey', 'higgsfieldKey'] as const;
export const MASK = '••••';
export function maskSettings<T extends Record<string, any>>(s: T): T {
  const out: Record<string, any> = { ...s };
  for (const k of SECRET_KEYS) { const v = String(s[k] || ''); out[k] = v ? MASK + v.slice(-4) : ''; }
  return out as T;
}
/** drop masked (unchanged) secret values from a settings PATCH so they don't overwrite the stored keys */
export function unmaskPatch(b: Record<string, any>) {
  for (const k of SECRET_KEYS) if (typeof b[k] === 'string' && b[k].startsWith(MASK)) delete b[k];
  return b;
}
