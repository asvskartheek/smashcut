import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { chromium, type Browser, type Page } from 'playwright-core';
import { getSettings, moduleDir, BROWSERS_DIR } from '../config.ts';
import { which } from '../bin.ts';

// ---------- which Chromium renders frames ----------
// 1. STUDIO_CHROMIUM (explicit executable)
// 2. Playwright's Chrome Headless Shell of the exact revision this playwright-core expects — in ~/.smashcut/browsers,
//    PLAYWRIGHT_BROWSERS_PATH or the default ms-playwright cache
// 3. an installed Google Chrome / Chromium (skipped with STUDIO_NO_SYSTEM_CHROME=1)
// 4. otherwise download Chrome Headless Shell into ~/.smashcut/browsers (once, with progress in the console)
export interface BrowserInfo { source: 'env' | 'playwright' | 'system' | 'missing'; executablePath?: string; detail: string }

const PW_DIR = moduleDir('playwright-core');
function headlessShellRevision(): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(PW_DIR, 'browsers.json'), 'utf8'));
    return j.browsers.find((b: any) => b.name === 'chromium-headless-shell')?.revision || null;
  } catch { return null; }
}
function defaultPlaywrightCache() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright');
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'ms-playwright');
}
function headlessShellExe(dir: string): string | null {
  const arm = os.arch() === 'arm64';
  const sub = process.platform === 'darwin' ? (arm ? 'chrome-headless-shell-mac-arm64' : 'chrome-headless-shell-mac-x64')
    : process.platform === 'linux' ? (arm ? 'chrome-headless-shell-linux-arm64' : 'chrome-headless-shell-linux64')
    : process.platform === 'win32' ? 'chrome-headless-shell-win64' : null;
  if (!sub) return null;
  const p = path.join(dir, sub, process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell');
  return fs.existsSync(p) && fs.existsSync(path.join(dir, 'INSTALLATION_COMPLETE')) ? p : null;
}
function systemChrome(): string | null {
  const cands: string[] = [];
  if (process.platform === 'darwin') {
    for (const base of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      cands.push(path.join(base, 'Google Chrome.app/Contents/MacOS/Google Chrome'), path.join(base, 'Chromium.app/Contents/MacOS/Chromium'));
    }
  } else if (process.platform === 'linux') {
    for (const n of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']) { const p = which(n); if (p) cands.push(p); }
    cands.push('/opt/google/chrome/chrome');
  } else if (process.platform === 'win32') {
    for (const base of [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) if (base) cands.push(path.join(base, 'Google/Chrome/Application/chrome.exe'));
  }
  for (const c of cands) {
    try {
      const real = fs.realpathSync(c);
      if (real.includes('/snap/')) continue; // snap-confined Chromium cannot be driven reliably
      if (fs.statSync(real).isFile()) return c;
    } catch {}
  }
  return null;
}

export function findBrowser(): BrowserInfo {
  const env = process.env.STUDIO_CHROMIUM;
  if (env && fs.existsSync(env)) return { source: 'env', executablePath: env, detail: `STUDIO_CHROMIUM=${env}` };
  const rev = headlessShellRevision();
  if (rev) {
    for (const root of [BROWSERS_DIR, process.env.PLAYWRIGHT_BROWSERS_PATH, defaultPlaywrightCache()]) {
      if (!root) continue;
      const exe = headlessShellExe(path.join(root, `chromium_headless_shell-${rev}`));
      if (exe) return { source: 'playwright', executablePath: exe, detail: `Chrome Headless Shell r${rev} (${root})` };
    }
  }
  const sys = process.env.STUDIO_NO_SYSTEM_CHROME ? null : systemChrome();
  if (sys) return { source: 'system', executablePath: sys, detail: sys };
  return { source: 'missing', detail: 'no Chromium found' };
}

let installP: Promise<BrowserInfo> | null = null;
export let browserInstalling = false;
export let lastLaunchError: string | null = null;

/** find a render browser, downloading Chrome Headless Shell into the studio home when there is none */
export function ensureBrowser(): Promise<BrowserInfo> {
  const found = findBrowser();
  if (found.source !== 'missing') return Promise.resolve(found);
  if (!installP) {
    installP = new Promise<BrowserInfo>((resolve, reject) => {
      browserInstalling = true;
      console.log(`  Downloading Chrome Headless Shell for rendering (~100 MB, once) → ${BROWSERS_DIR}`);
      fs.mkdirSync(BROWSERS_DIR, { recursive: true });
      const p = spawn(process.execPath, [path.join(PW_DIR, 'cli.js'), 'install', 'chromium-headless-shell'], {
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: BROWSERS_DIR }, stdio: ['ignore', 'inherit', 'inherit'],
      });
      p.on('error', reject);
      p.on('close', (code) => {
        const b = findBrowser();
        if (code === 0 && b.source !== 'missing') { console.log(`  Render browser ready: ${b.detail}`); resolve(b); }
        else reject(new Error(`Chromium download failed (exit ${code}). Retry with: PLAYWRIGHT_BROWSERS_PATH=${BROWSERS_DIR} npx playwright-core install chromium-headless-shell — or install Google Chrome, or set STUDIO_CHROMIUM=/path/to/chrome`));
      });
    }).finally(() => { browserInstalling = false; installP = null; });
  }
  return installP;
}

let browserP: Promise<Browser> | null = null;
// a browser that has served many pages is retired: new pages go to a fresh one, the old one closes once its last
// page is done. Chromium's browser process grows over thousands of contexts (an hour-long export opens hundreds),
// and a fresh process also drops whatever a crashed renderer left behind.
const RECYCLE_PAGES = Number(process.env.STUDIO_BROWSER_RECYCLE) || 60;
let liveBrowser: Browser | null = null;
const usage = new WeakMap<Browser, { pages: number; active: number; retired: boolean }>();
function useOf(b: Browser) { let u = usage.get(b); if (!u) usage.set(b, (u = { pages: 0, active: 0, retired: false })); return u; }
function retire(b: Browser) {
  const u = useOf(b);
  if (!u.retired) { u.retired = true; if (liveBrowser === b) { browserP = null; liveBrowser = null; } }
  if (u.active === 0) b.close().catch(() => {});
}
export function getBrowser(): Promise<Browser> {
  if (!browserP) {
    browserP = (async () => {
      const info = await ensureBrowser();
      return chromium.launch({
        executablePath: info.executablePath,
        timeout: 60_000,
        args: ['--autoplay-policy=no-user-gesture-required', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--font-render-hinting=none',
          // a render browser needs none of the browser services: less memory, no background network or CPU
          '--mute-audio', '--no-first-run', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
          '--disable-sync', '--disable-breakpad', '--disable-domain-reliability', '--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,CalculateNativeWinOcclusion'],
      });
    })();
    const p = browserP;
    p.then((b) => { lastLaunchError = null; if (browserP === p) liveBrowser = b; b.on('disconnected', () => { if (liveBrowser === b) { browserP = null; liveBrowser = null; } }); })
      .catch((e) => { lastLaunchError = String(e?.message || e).split('\n').slice(0, 6).join('\n'); browserP = null; });
  }
  return browserP;
}

// the render browser (a main process + GPU + renderers: 300–600 MB) is closed when nothing has rendered for a while
// and launched again on the next render (~0.5 s); it used to live as long as the editor
const IDLE_CLOSE_MS = Number(process.env.STUDIO_BROWSER_IDLE_MS) || 60_000;
let idleTimer: NodeJS.Timeout | null = null;
function cancelIdleClose() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
function scheduleIdleClose() {
  cancelIdleClose();
  idleTimer = setTimeout(async () => {
    idleTimer = null;
    if (sem.active > 0 || !browserP) return;
    const b = await browserP.catch(() => null);
    if (sem.active > 0) return;
    browserP = null; liveBrowser = null;
    await b?.close().catch(() => {});
  }, IDLE_CLOSE_MS);
  idleTimer.unref?.();
}

class Semaphore {
  private queue: (() => void)[] = [];
  active = 0;
  get waiting() { return this.queue.length; }
  constructor(private max: () => number) {}
  async acquire() {
    cancelIdleClose();
    if (this.active < this.max()) { this.active++; return; }
    await new Promise<void>((r) => this.queue.push(r));
    this.active++;
  }
  release() { this.active--; const n = this.queue.shift(); if (n) n(); else if (this.active === 0) scheduleIdleClose(); }
}
const sem = new Semaphore(() => getSettings().renderWorkers);
/** pages rendering or waiting for a slot right now (background work such as gallery previews yields to them) */
export const renderLoad = () => sem.active + sem.waiting;

/** run fn with a fresh page of the given viewport; limited by renderWorkers */
/**
 * A fresh page (own context) in the shared headless browser. If the browser's compositor breaks
 * ("Unable to capture screenshot", crashed target — e.g. after many software-WebGL frames), the browser is
 * relaunched and fn runs once more on a new page.
 */
export async function withPage<T>(viewport: { width: number; height: number }, fn: (page: Page, errors: string[]) => Promise<T>, o: { retries?: number } = {}): Promise<T> {
  const retries = o.retries ?? 1;
  for (let attempt = 0; ; attempt++) {
    try {
      return await withPageOnce(viewport, fn);
    } catch (e) {
      const msg = String((e as Error)?.message);
      const broken = /Unable to capture screenshot|Target crashed|Page crashed/i.test(msg);
      const transient = /Target page, context or browser has been closed|Browser has been closed|Failed to create browser context|Target closed|browser has disconnected/i.test(msg);
      if ((!broken && !transient) || attempt >= retries) throw e;
      const b = await browserP?.catch(() => null);
      // relaunch only a broken or dead browser — relaunching a live one would kill every other render running on it
      // a call that never answered (took over …) means a wedged browser: retire it like a broken one
      if (b && (broken || /took over/.test(msg) || !b.isConnected())) retire(b);
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
}

/** a browser-lifecycle step that must not wait forever (a browser killed mid-call can leave its promise unsettled) */
function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`Target page, context or browser has been closed (${what} took over ${ms / 1000} s)`)), ms); })]).finally(() => clearTimeout(timer));
}

async function withPageOnce<T>(viewport: { width: number; height: number }, fn: (page: Page, errors: string[]) => Promise<T>): Promise<T> {
  await sem.acquire();
  let ctx: Awaited<ReturnType<Browser['newContext']>> | undefined;
  let used: Browser | undefined;
  try {
    let b = await bounded(getBrowser(), 90_000, 'browser launch');
    if (useOf(b).retired || !b.isConnected()) { if (liveBrowser === b) { browserP = null; liveBrowser = null; } b = await bounded(getBrowser(), 90_000, 'browser launch'); }
    const u = useOf(b);
    u.pages++; u.active++;
    used = b;
    const ctxP = b.newContext({ viewport, deviceScaleFactor: 1 });
    ctx = await bounded(ctxP, 30_000, 'new context').catch((e) => { ctxP.then((c) => c.close().catch(() => {})).catch(() => {}); throw e; });
    const page = await bounded(ctx.newPage(), 30_000, 'new page');
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    return await fn(page, errors);
  } finally {
    // the page slot is released even if closing a context of a killed browser never settles
    await bounded(ctx?.close() ?? Promise.resolve(), 10_000, 'context close').catch(() => {});
    if (used) {
      const u = useOf(used);
      u.active--;
      if (u.retired || u.pages >= RECYCLE_PAGES) retire(used);
    }
    sem.release();
  }
}

export async function closeBrowser() { if (browserP) (await browserP.catch(() => null))?.close().catch(() => {}); }

/** memory left under this process's cgroup limit (v2 memory.max, or v1 memory.limit_in_bytes), MB; null if unlimited */
function cgroupHeadroomMB(): number | null {
  try {
    const lines = fs.readFileSync('/proc/self/cgroup', 'utf8').split('\n');
    const v1 = lines.find((l) => /^\d+:memory:/.test(l))?.split(':')[2];
    const v2 = lines.find((l) => l.startsWith('0::'))?.slice(3);
    const read = (f: string) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };
    let limit: string | null = null, usage: string | null = null, inactive = 0;
    if (v1 != null) {
      limit = read(`/sys/fs/cgroup/memory${v1}/memory.limit_in_bytes`); usage = read(`/sys/fs/cgroup/memory${v1}/memory.usage_in_bytes`);
      inactive = Number(/total_inactive_file (\d+)/.exec(read(`/sys/fs/cgroup/memory${v1}/memory.stat`) || '')?.[1] || 0);
    }
    if ((!limit || !usage) && v2 != null) {
      limit = read(`/sys/fs/cgroup${v2}/memory.max`); usage = read(`/sys/fs/cgroup${v2}/memory.current`);
      inactive = Number(/inactive_file (\d+)/.exec(read(`/sys/fs/cgroup${v2}/memory.stat`) || '')?.[1] || 0);
    }
    if (!limit || !usage || limit === 'max' || Number(limit) > 2 ** 60) return null;
    return (Number(limit) - Number(usage) + inactive) / 2 ** 20;
  } catch { return null; }
}

/**
 * Memory the OS can hand out right now, in MB (Linux: MemAvailable; macOS: free + inactive + speculative + purgeable
 * pages — os.freemem() there leaves out the reclaimable cache and reads near zero on a healthy Mac). Cached for 1 s.
 */
let memCache = { at: 0, mb: Infinity };
export function availableMemoryMB(): number {
  if (Date.now() - memCache.at < 1000) return memCache.mb;
  let mb = os.freemem() / 2 ** 20;
  try {
    if (process.platform === 'linux') {
      const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
      if (m) mb = Number(m[1]) / 1024;
      // in a container (Docker, a cloud worker) the cgroup's limit is what counts, not the host's free memory
      const cg = cgroupHeadroomMB();
      if (cg != null) mb = Math.min(mb, cg);
    } else if (process.platform === 'darwin') {
      const out = execFileSync('vm_stat', { timeout: 1000 }).toString();
      const page = Number(/page size of (\d+) bytes/.exec(out)?.[1] || 16384);
      const pages = (k: string) => Number(new RegExp(`Pages ${k}:\\s+(\\d+)`).exec(out)?.[1] || 0);
      mb = ((pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * page) / 2 ** 20;
    }
  } catch {}
  memCache = { at: Date.now(), mb };
  return mb;
}
