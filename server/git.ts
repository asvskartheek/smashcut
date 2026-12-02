import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { run, Mutex } from './util.ts';

const mutex = new Mutex();
const ENV = { GIT_AUTHOR_NAME: 'Smashcut', GIT_AUTHOR_EMAIL: 'studio@localhost', GIT_COMMITTER_NAME: 'Smashcut', GIT_COMMITTER_EMAIL: 'studio@localhost' };

export async function gitInit(dir: string) {
  if (fs.existsSync(path.join(dir, '.git'))) { await tameRepo(dir); return; }
  await run('git', ['init', '-q'], { cwd: dir });
  await tameRepo(dir);
  await commit(dir, 'Project created');
}

/**
 * Project repos get many small commits (snapshots before/after every agent task, sub-agents' own commits). With git's
 * defaults each one may start a detached `git maintenance` / `gc` / `repack` in the background — on a repo holding
 * big videos those run for hours at ~350 MB each and pile up until an 8 GB Mac runs out of memory. Automatic
 * maintenance is turned off in project repos (the repo is local history, not something to optimise in the background).
 */
const tamed = new Set<string>();
export async function tameRepo(dir: string) {
  if (tamed.has(dir) || !fs.existsSync(path.join(dir, '.git'))) return;
  tamed.add(dir);
  for (const [k, v] of [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['maintenance.strategy', 'none'], ['pack.threads', '1']]) {
    await run('git', ['config', '--local', k, v], { cwd: dir });
  }
}

/** files at least this big never go into a project's git history (videos, renders, audio stems: they belong in media/) */
export const MAX_GIT_FILE = 20 * 1024 * 1024;
const EXCL_START = '# >>> smashcut: large files, kept out of git (managed) >>>';
const EXCL_END = '# <<< smashcut <<<';
/**
 * Keep large files out of the history: new ones are listed in .git/info/exclude (so `git add -A` by the studio or by an
 * agent skips them), ones already tracked are untracked (they stay on disk; past commits keep them).
 */
async function excludeLarge(dir: string) {
  const ls = async (args: string[]) => { const r = await run('git', ['ls-files', '-z', ...args], { cwd: dir }); return r.code === 0 ? r.stdout.split('\0').filter(Boolean) : []; };
  const big = (rel: string) => { try { return fs.statSync(path.join(dir, rel)).size >= MAX_GIT_FILE; } catch { return false; } };
  const untracked = (await ls(['--others', '--exclude-standard'])).filter(big);
  const tracked = (await ls([])).filter(big);
  if (!untracked.length && !tracked.length) return;
  const file = path.join(dir, '.git', 'info', 'exclude');
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const a = text.indexOf(EXCL_START), b = text.indexOf(EXCL_END);
  const prev = a >= 0 && b > a ? text.slice(a + EXCL_START.length, b).split('\n').map((l) => l.trim()).filter(Boolean) : [];
  const esc = (rel: string) => '/' + rel.replace(/([\\*?[\]!# ])/g, '\\$1');
  const list = [...new Set([...prev, ...[...untracked, ...tracked].map(esc)])];
  const block = `${EXCL_START}\n${list.join('\n')}\n${EXCL_END}\n`;
  const rest = a >= 0 && b > a ? text.slice(0, a) + text.slice(b + EXCL_END.length).replace(/^\n/, '') : text;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, (rest && !rest.endsWith('\n') ? rest + '\n' : rest) + block);
  if (tracked.length) await run('git', ['rm', '-q', '--cached', '--', ...tracked], { cwd: dir });
}

export function commit(dir: string, message: string, paths: string[] = ['-A']): Promise<string | null> {
  return mutex.run(async () => {
    await tameRepo(dir);
    await excludeLarge(dir);
    const addArgs = paths[0] === '-A' ? ['add', '-A'] : ['add', '-A', '--', ...paths.filter((p) => fs.existsSync(path.join(dir, p)))];
    await run('git', addArgs, { cwd: dir, env: ENV });
    const st = await run('git', ['diff', '--cached', '--quiet'], { cwd: dir });
    if (st.code === 0) return head(dir);
    // no automatic gc after this commit, whatever the repo's or the user's global config says
    const r = await run('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '-m', message], { cwd: dir, env: ENV });
    if (r.code !== 0) return null;
    return head(dir);
  });
}

export async function head(dir: string) {
  const r = await run('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir });
  return r.code === 0 ? r.stdout.trim() : null;
}

export interface Version { sha: string; date: string; message: string }
export async function log(dir: string, rel?: string, limit = 50): Promise<Version[]> {
  const args = ['log', `-n${limit}`, '--format=%h%x1f%cI%x1f%s'];
  if (rel) args.push('--', rel);
  const r = await run('git', args, { cwd: dir });
  if (r.code !== 0) return [];
  return r.stdout.trim().split('\n').filter(Boolean).map((l) => { const [sha, date, message] = l.split('\x1f'); return { sha, date, message }; });
}

export function restore(dir: string, sha: string, rel: string) {
  return mutex.run(async () => {
    await run('git', ['checkout', sha, '--', rel], { cwd: dir });
  });
}

/** materialise `rel` at commit `sha` into `outDir` (keeps relative structure) */
export async function exportAt(dir: string, sha: string, rel: string, outDir: string) {
  if (fs.existsSync(path.join(outDir, rel))) return;
  fs.mkdirSync(outDir, { recursive: true });
  const r = await run('git', ['ls-tree', '-r', '--name-only', sha, '--', rel], { cwd: dir });
  for (const f of r.stdout.trim().split('\n').filter(Boolean)) {
    const show = await new Promise<Buffer>((resolve, reject) => {
      const p = spawn('git', ['show', `${sha}:${f}`], { cwd: dir });
      const chunks: Buffer[] = [];
      p.stdout.on('data', (d: Buffer) => chunks.push(d));
      p.on('close', (code: number) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error('git show failed ' + f))));
    });
    const dst = path.join(outDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, show);
  }
}
