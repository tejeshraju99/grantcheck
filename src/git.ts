import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' });
  return stdout;
}

export interface ChangedFile { path: string; oldPath?: string; status: 'added' | 'deleted' | 'changed' }

/** Turns what the user typed into a commit id. Option-like input can't reach other git commands. */
export async function resolveCommit(cwd: string, ref: string): Promise<string> {
  return (await git(cwd, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)).trim();
}

export async function detectBase(cwd: string): Promise<string | undefined> {
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    try { await resolveCommit(cwd, ref); return ref; } catch { /* try the next name */ }
  }
  return undefined;
}

/** Profiles and permission sets under cwd that differ from where this branch left the base. Paths are relative to root; prefix is cwd's own path there. */
export async function changedAccessFiles(cwd: string, commit: string) {
  const root = (await git(cwd, 'rev-parse', '--show-toplevel')).replace(/\r?\n$/, '');
  const prefix = (await git(cwd, 'rev-parse', '--show-prefix')).replace(/\r?\n$/, '');
  const base = await git(cwd, 'merge-base', commit, 'HEAD').then((s) => s.trim(), () => commit);
  const patterns = ['profile', 'permissionset', 'mutingpermissionset', 'permissionsetgroup'].map((kind) => `*.${kind}-meta.xml`);

  const files: ChangedFile[] = [];
  const diff = (await git(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '-M', base, '--', ...patterns)).split('\0');
  for (let i = 0; i + 1 < diff.length;) {
    const status = diff[i++]!;
    if (/^[RC]/.test(status)) {
      const oldPath = diff[i++]!;
      files.push({ oldPath, path: diff[i++]!, status: 'changed' });
    } else {
      files.push({ path: diff[i++]!, status: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'changed' });
    }
  }
  const untracked = await git(cwd, 'ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', ...patterns);
  for (const path of untracked.split('\0').filter(Boolean)) {
    // A file removed from the index but still on disk shows up in both lists.
    const known = files.find((f) => f.path === path);
    if (known) known.status = 'changed'; else files.push({ path, status: 'added' });
  }
  return { root, prefix, base, files };
}

export const fileAt = (root: string, commit: string, path: string) => git(root, 'show', `${commit}:${path}`);
