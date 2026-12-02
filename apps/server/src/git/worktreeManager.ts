import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WorktreeInfo {
  isGitRepo: boolean;
  worktreePath: string;
  branchName: string | null;
  baseBranch: string | null;
  warning?: string;
}

export interface DiffReport {
  isGitRepo: boolean;
  branchName: string | null;
  baseBranch: string | null;
  statusLines: string[];
  diffStat: string;
  diffText: string;
  hasChanges: boolean;
  mergeCheck?: {
    clean: boolean;
    message: string;
  };
}

export class GitWorktreeManager {
  // Serializes mutating git calls per repo to avoid Windows .git/index.lock collisions
  private locks = new Map<string, Promise<void>>();

  private async withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(repoPath).toLowerCase();
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  private async git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
    return { stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
  }

  async isTaskWorktree(repoPath: string, worktreePath: string, branchName: string): Promise<boolean> {
    try {
      const root = fs.realpathSync(repoPath);
      const worktree = fs.realpathSync(worktreePath);
      if (!path.relative(root, worktree)) return false;
      const [base, linked, top, branch] = await Promise.all([
        this.git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
        this.git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
        this.git(worktree, ['rev-parse', '--show-toplevel']),
        this.git(worktree, ['symbolic-ref', '--quiet', 'HEAD'])
      ]);
      return !path.relative(fs.realpathSync(base.stdout), fs.realpathSync(linked.stdout)) &&
        !path.relative(fs.realpathSync(top.stdout), worktree) && branch.stdout === `refs/heads/${branchName}`;
    } catch {
      return false;
    }
  }

  async isGitRepo(repoPath: string): Promise<boolean> {
    if (!fs.existsSync(repoPath)) return false;
    try {
      const { stdout } = await this.git(repoPath, ['rev-parse', '--is-inside-work-tree']);
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  async hasCommits(repoPath: string): Promise<boolean> {
    try {
      await this.git(repoPath, ['rev-parse', '--verify', 'HEAD']);
      return true;
    } catch {
      return false;
    }
  }

  async getCurrentBranch(repoPath: string): Promise<string> {
    try {
      const { stdout } = await this.git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      return stdout.trim() || 'main';
    } catch {
      return 'main';
    }
  }

  async inspectRepo(repoPath: string): Promise<{
    exists: boolean;
    isGitRepo: boolean;
    currentBranch: string | null;
    dirtyCount: number;
  }> {
    const exists = fs.existsSync(repoPath);
    if (!exists) {
      return { exists: false, isGitRepo: false, currentBranch: null, dirtyCount: 0 };
    }
    const isGit = await this.isGitRepo(repoPath);
    if (!isGit) {
      return { exists: true, isGitRepo: false, currentBranch: null, dirtyCount: 0 };
    }
    const currentBranch = (await this.hasCommits(repoPath)) ? await this.getCurrentBranch(repoPath) : '(no commits)';
    let dirtyCount = 0;
    try {
      const { stdout } = await this.git(repoPath, ['status', '--porcelain']);
      dirtyCount = stdout ? stdout.split(/\r?\n/).filter(Boolean).length : 0;
    } catch {
      dirtyCount = 0;
    }
    return { exists: true, isGitRepo: true, currentBranch, dirtyCount };
  }

  async ensureWorktree(repoPath: string, taskId: string, agentId?: string): Promise<WorktreeInfo> {
    const resolvedRepo = path.resolve(repoPath);
    if (!(await this.isGitRepo(resolvedRepo))) {
      return {
        isGitRepo: false,
        worktreePath: resolvedRepo,
        branchName: null,
        baseBranch: null,
        warning: '目标目录不是 Git 仓库，将直接在原目录运行（无 Worktree 隔离）。'
      };
    }

    if (!(await this.hasCommits(resolvedRepo))) {
      return {
        isGitRepo: true,
        worktreePath: resolvedRepo,
        branchName: null,
        baseBranch: null,
        warning: 'Git 仓库尚无初始提交（HEAD 不存在），暂无法创建 Worktree，将直接在原目录运行。'
      };
    }

    return this.withRepoLock(resolvedRepo, async () => {
      const baseBranch = await this.getCurrentBranch(resolvedRepo);
      const branchName = agentId ? `aiwork/${taskId}/${agentId}` : `aiwork/${taskId}`;
      const worktreesRoot = path.join(resolvedRepo, '.worktrees');
      const worktreePath = agentId ? path.join(worktreesRoot, taskId, agentId) : path.join(worktreesRoot, taskId);

      if (fs.existsSync(worktreePath)) {
        if (!await this.isTaskWorktree(resolvedRepo, worktreePath, branchName)) throw new Error('任务目录已存在，但与当前任务分支不匹配。');
        return { isGitRepo: true, worktreePath, branchName, baseBranch };
      }

      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
      // Check if branch already exists
      let branchExists = false;
      try {
        await this.git(resolvedRepo, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
        branchExists = true;
      } catch {
        branchExists = false;
      }

      if (branchExists) {
        await this.git(resolvedRepo, ['worktree', 'add', worktreePath, branchName]);
      } else {
        await this.git(resolvedRepo, ['worktree', 'add', '-b', branchName, worktreePath, baseBranch]);
      }

      return { isGitRepo: true, worktreePath, branchName, baseBranch };
    });
  }

  async getDiff(repoPath: string, worktreePath: string | null, branchName: string | null, baseBranch: string | null): Promise<DiffReport> {
    if (branchName && (!worktreePath || !await this.isTaskWorktree(repoPath, worktreePath, branchName))) {
      throw new Error('任务工作树不可用，请恢复原工作树后查看 Diff。');
    }
    const targetDir = worktreePath && fs.existsSync(worktreePath) ? worktreePath : repoPath;
    if (!(await this.isGitRepo(targetDir))) {
      return {
        isGitRepo: false,
        branchName: null,
        baseBranch: null,
        statusLines: [],
        diffStat: '',
        diffText: '',
        hasChanges: false
      };
    }

    const statusRes = await this.git(targetDir, ['status', '--short', '--untracked-files=all']);
    const statusLines = statusRes.stdout ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];

    let diffStat = '';
    let diffText = '';
    const hasHead = await this.hasCommits(targetDir);
    // A scratch index includes staged, unstaged and new files without changing the user's index.
    const commit = statusLines.length ? await this.snapshotWorktree(targetDir) : (hasHead ? 'HEAD' : null);
    if (commit) {
      const baseline = baseBranch && branchName
        ? (await this.git(targetDir, ['merge-base', baseBranch, commit])).stdout
        : hasHead ? 'HEAD' : null;
      const diffArgs = baseline ? ['diff', baseline, commit] : ['diff-tree', '--root', '--no-commit-id', '-r', commit];
      diffStat = (await this.git(targetDir, [...diffArgs, '--stat'])).stdout;
      diffText = (await this.git(targetDir, [...diffArgs, '-p'])).stdout;
    }

    let mergeCheck: DiffReport['mergeCheck'];
    if (baseBranch && branchName && fs.existsSync(repoPath)) {
      try {
        const mergeCommit = commit === 'HEAD' ? branchName : commit!;
        await this.git(repoPath, ['merge-tree', '--write-tree', baseBranch, mergeCommit]);
        mergeCheck = { clean: true, message: `可无冲突合并到 ${baseBranch}` };
      } catch (err) {
        const msg = this.gitErrorText(err);
        mergeCheck = {
          clean: false,
          message: msg.includes('CONFLICT') ? `检测到与 ${baseBranch} 存在合并冲突` : `预检查提示：${msg.slice(0, 160)}`
        };
      }
    }

    return {
      isGitRepo: true,
      branchName,
      baseBranch,
      statusLines,
      diffStat,
      diffText: diffText.slice(0, 120_000),
      hasChanges: statusLines.length > 0 || diffText.length > 0,
      mergeCheck
    };
  }

  private gitErrorText(err: unknown): string {
    const failure = err as { stdout?: string; stderr?: string; message?: string };
    return `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`.trim() || failure.message || String(err);
  }

  private async snapshotWorktree(worktree: string): Promise<string> {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwork-git-index-'));
    const env = {
      ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index'),
      GIT_AUTHOR_NAME: 'AIWork', GIT_AUTHOR_EMAIL: 'preview@aiwork.local',
      GIT_COMMITTER_NAME: 'AIWork', GIT_COMMITTER_EMAIL: 'preview@aiwork.local'
    };
    try {
      const hasHead = await this.hasCommits(worktree);
      await this.git(worktree, hasHead ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], env);
      await this.git(worktree, ['add', '-A'], env);
      const tree = await this.git(worktree, ['write-tree'], env);
      const commit = await this.git(worktree, ['commit-tree', tree.stdout, ...(hasHead ? ['-p', 'HEAD'] : []), '-m', 'AIWork merge preview'], env);
      return commit.stdout;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  async commitAndMerge(
    repoPath: string,
    worktreePath: string,
    branchName: string,
    baseBranch: string,
    commitMessage: string,
    cleanup = true
  ): Promise<{ merged: boolean; cleanupComplete: boolean; message: string }> {
    const resolvedRepo = path.resolve(repoPath);
    return this.withRepoLock(resolvedRepo, async () => {
      if (!await this.isTaskWorktree(resolvedRepo, worktreePath, branchName)) throw new Error('任务工作树不可用，无法安全合并。');
      const current = await this.getCurrentBranch(resolvedRepo);
      const baseStatus = await this.git(resolvedRepo, ['status', '--porcelain', '--untracked-files=no']);
      if (baseStatus.stdout ||
          await this.readMergeHead(resolvedRepo)) throw new Error('主工作区存在未提交改动或未结束的合并。');
      // 1. Auto-stage & commit any uncommitted changes inside the worktree
      const status = await this.git(worktreePath, ['status', '--porcelain']);
      if (status.stdout.trim().length > 0) {
        await this.git(worktreePath, ['add', '-A']);
        await this.git(worktreePath, ['commit', '-m', commitMessage]);
      }

      const commit = await this.git(worktreePath, ['rev-parse', 'HEAD']);
      try {
        await this.git(resolvedRepo, ['merge-tree', '--write-tree', baseBranch, commit.stdout]);
      } catch (err) {
        throw new Error(`无法合并至 ${baseBranch}：${this.gitErrorText(err).slice(0, 600)}`);
      }
      const originalHead = current === 'HEAD' ? (await this.git(resolvedRepo, ['rev-parse', 'HEAD'])).stdout : null;
      if (current !== baseBranch) await this.git(resolvedRepo, ['checkout', baseBranch]);
      try {
        if (await this.readMergeHead(resolvedRepo)) throw new Error('主工作区已有另一项合并。');
        await this.git(resolvedRepo, ['merge', '--no-ff', commit.stdout, '-m', `Merge ${branchName}: ${commitMessage}`]);
      } catch (err) {
        if (await this.readMergeHead(resolvedRepo) === commit.stdout) await this.git(resolvedRepo, ['merge', '--abort']);
        if (current !== baseBranch && !await this.readMergeHead(resolvedRepo)) {
          await this.git(resolvedRepo, originalHead ? ['checkout', '--detach', originalHead] : ['checkout', current]);
        }
        throw err;
      }

      // 3. Cleanup worktree & branch if requested
      let cleanupComplete = false;
      if (cleanup) {
        try {
          await this.git(resolvedRepo, ['worktree', 'remove', '--force', worktreePath]);
          this.cleanupEmptyParent(resolvedRepo, worktreePath);
          await this.git(resolvedRepo, ['branch', '-d', branchName]);
          cleanupComplete = true;
        } catch {
          // On Windows, a file handle may linger briefly; leave branch intact if removal fails
        }
      }

      const warning = cleanup && !cleanupComplete ? '，工作树或分支清理未完成，可稍后重试清理' : '';
      return { merged: true, cleanupComplete, message: `已将 ${branchName} 合并至 ${baseBranch}${warning}` };
    });
  }

  private async readMergeHead(repo: string): Promise<string | null> {
    const result = await this.git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD']);
    try {
      return fs.readFileSync(result.stdout, 'utf8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async discardWorktree(repoPath: string, worktreePath: string | null, branchName: string | null): Promise<void> {
    if (!branchName) return;
    const resolvedRepo = path.resolve(repoPath);
    if (!(await this.isGitRepo(resolvedRepo))) throw new Error('原 Git 仓库不可用，无法清理任务分支。');
    await this.withRepoLock(resolvedRepo, async () => {
      if (worktreePath && fs.existsSync(worktreePath)) {
        if (!await this.isTaskWorktree(resolvedRepo, worktreePath, branchName)) throw new Error('无法确认工作树属于当前任务。');
        await this.git(resolvedRepo, ['worktree', 'remove', '--force', worktreePath]);
        this.cleanupEmptyParent(resolvedRepo, worktreePath);
      }
      const branch = await this.git(resolvedRepo, ['for-each-ref', '--format=%(refname)', `refs/heads/${branchName}`]);
      if (branch.stdout.split(/\r?\n/).includes(`refs/heads/${branchName}`)) await this.git(resolvedRepo, ['branch', '-D', branchName]);
    });
  }

  private cleanupEmptyParent(resolvedRepo: string, worktreePath: string): void {
    const worktreesRoot = path.resolve(resolvedRepo, '.worktrees');
    const parent = path.dirname(path.resolve(worktreePath));
    if (parent !== worktreesRoot && parent.startsWith(worktreesRoot + path.sep)) {
      try {
        fs.rmdirSync(parent);
      } catch {
        // Not empty or already removed
      }
    }
  }
}
