// Update check: tells users when their clone is behind the repo's main branch.
//
// The server compares its own git HEAD with the latest commit on origin/main (git ls-remote, which
// reads only and changes nothing in the clone). The check runs in the background at startup and
// again every 6 hours; tool calls never wait for it. When the clone is behind, every result carries
// an UPDATE_AVAILABLE warning with the update steps. Offline, non-git installs, or any git error mean
// no warning. BURNS_GSC_UPDATE_CHECK=off turns the check off.
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const RECHECK_MS = 6 * 60 * 60 * 1000;
const GIT_TIMEOUT_MS = 8000;

// Non-interactive git: no terminal, askpass or SSH passphrase prompts, and no lazy object fetches in
// partial clones (which would write to the clone). The 8-second timeout bounds anything that would wait.
// npm and npx installs are not git clones, so they get no warning; `npx -y burns-gsc@latest` stays current.
const GIT_ENV = {
  GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', SSH_ASKPASS: 'echo', SSH_ASKPASS_REQUIRE: 'never',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=5', GIT_NO_LAZY_FETCH: '1',
};

/** Run git in the repo. Resolves { code, stdout }; never rejects. */
export function runGit(repoDir, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', repoDir, '-c', 'core.askPass=echo', ...args], { timeout: GIT_TIMEOUT_MS, env: { ...process.env, ...GIT_ENV } }, (err, stdout) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || '').trim() });
    });
  });
}

export class UpdateChecker {
  constructor({ repoDir = REPO_DIR, run = runGit, now = Date.now, env = process.env } = {}) {
    this.repoDir = repoDir; this.run = run; this.now = now;
    this.enabled = String(env.BURNS_GSC_UPDATE_CHECK || '').toLowerCase() !== 'off';
    this.state = null; this.checkedAt = -Infinity; this.pending = null;
  }

  /** Start a check if none is running and the last one is older than 6 hours. Returns the pending promise. */
  kick() {
    if (!this.enabled || this.pending || this.now() - this.checkedAt < RECHECK_MS) return this.pending;
    this.pending = this.check().catch(() => null).finally(() => { this.checkedAt = this.now(); this.pending = null; });
    return this.pending;
  }

  async check() {
    this.state = null; // any failure below means no warning (quiet when offline)
    // The install must be the root of its own git clone, not a plain folder inside some other repo.
    const top = await this.run(this.repoDir, ['rev-parse', '--show-toplevel']);
    let root; try { root = realpathSync(this.repoDir); } catch { return null; }
    if (top.code !== 0 || top.stdout !== root) return null;
    const head = await this.run(this.repoDir, ['rev-parse', 'HEAD']);
    if (head.code !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout)) return null;
    const remote = await this.run(this.repoDir, ['ls-remote', 'origin', 'refs/heads/main']);
    const latest = remote.code === 0 ? remote.stdout.split(/\s+/)[0] : '';
    if (!/^[0-9a-f]{40}$/.test(latest)) return null;
    let behind = false;
    if (latest !== head.stdout) {
      // If main's latest commit isn't in the clone at all, the clone can't contain it: behind.
      const has = await this.run(this.repoDir, ['cat-file', '-e', `${latest}^{commit}`]);
      if (has.code !== 0) behind = true;
      else {
        const contains = await this.run(this.repoDir, ['merge-base', '--is-ancestor', latest, head.stdout]);
        if (contains.code === 0) behind = false;
        else if (contains.code === 1) {
          // In a shallow clone, ancestry past the shallow boundary is unknown: say nothing rather than guess.
          const shallow = await this.run(this.repoDir, ['rev-parse', '--is-shallow-repository']);
          if (shallow.stdout === 'true') return null;
          behind = true;
        } else return null;
      }
    }
    this.state = { behind, local: head.stdout, latest };
    return this.state;
  }

  /** The warning to attach to results, or null. */
  warning() {
    if (!this.state?.behind) return null;
    return {
      code: 'UPDATE_AVAILABLE',
      message: `A newer burns-gsc is available (you have ${this.state.local.slice(0, 7)}, main is at ${this.state.latest.slice(0, 7)}). To update: cd ${this.repoDir} && git pull && npm install, then start a new session. Results from this version are still valid.`,
    };
  }
}
