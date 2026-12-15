import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { GitError, GitRunner } from './gitRunner';

export interface CurrentHead {
  kind: 'current';
  gitDir: string;
  branch: string | null;
  commitId: string | null;
}

export interface RemoteBranch {
  kind: 'remote';
  remote: string;
  branch: string;
  commitId: string;
}

export type BranchBase = CurrentHead | RemoteBranch;

export function baseName(base: BranchBase): string {
  if (base.kind === 'remote') return `${base.remote}/${base.branch}`;
  return base.branch ?? base.commitId!.slice(0, 8);
}

function remoteError(err: unknown, remote: string): Error {
  if (!(err instanceof GitError)) throw err;
  // Git 的远端错误可能带有包含凭据的 URL，不将原始 stderr 转发给用户或日志。
  if (/authentication failed|permission denied|could not read username|access denied/i.test(err.stderr)) {
    return new GitError(`无法访问 ${remote}，请检查 Git 访问凭据。`);
  }
  if (/couldn't find remote ref/i.test(err.stderr)) return new GitError('远端分支已不存在，请刷新后重新选择。');
  return new GitError(`无法获取 ${remote} 的分支，请检查网络、远端配置和访问权限。`);
}

const priority = ['main', 'master', 'develop'];
function order(name: string): number {
  const index = priority.indexOf(name);
  return index === -1 ? priority.length : index;
}

export class BranchService {
  constructor(private readonly runner: GitRunner, private readonly root: string) {}

  private async git(args: string[], signal?: AbortSignal): Promise<string> {
    return (await this.runner.exec(args, this.root, signal)).stdout.replace(/[\r\n]+$/, '');
  }

  // --quiet 用退出码 1 表示引用不存在或不是符号引用，其他错误必须保留。
  private async queryRef(args: string[]): Promise<string | null> {
    try {
      return await this.git(args);
    } catch (err) {
      if (err instanceof GitError && err.code === 1) return null;
      throw err;
    }
  }

  async current(): Promise<CurrentHead> {
    const [gitDir, ref, commitId] = await Promise.all([
      this.git(['rev-parse', '--absolute-git-dir']),
      this.queryRef(['symbolic-ref', '--quiet', 'HEAD']),
      this.queryRef(['rev-parse', '--verify', '--quiet', 'HEAD']),
    ]);
    if (!ref && !commitId) throw new GitError('无法确定当前提交，请检查仓库状态。');
    return { kind: 'current', gitDir, branch: ref?.replace(/^refs\/heads\//, '') ?? null, commitId };
  }

  async remotes(signal?: AbortSignal): Promise<string[]> {
    return (await this.git(['remote'], signal)).split(/\r?\n/).filter(Boolean);
  }

  async list(remote: string, signal: AbortSignal): Promise<RemoteBranch[]> {
    const text = await this.git(['ls-remote', '--refs', '--', remote, 'refs/heads/*'], signal)
      .catch((err) => { throw remoteError(err, remote); });
    const result: RemoteBranch[] = [];
    for (const line of text.split(/\r?\n/)) {
      const match = /^([0-9a-f]+)\trefs\/heads\/(.+)$/.exec(line);
      if (match && match[2] !== 'HEAD') {
        result.push({ kind: 'remote', remote, branch: match[2], commitId: match[1] });
      }
    }
    return result.sort((a, b) => order(a.branch) - order(b.branch) || a.branch.localeCompare(b.branch));
  }

  private async fetch(base: RemoteBranch): Promise<string> {
    const { remote, branch } = base;
    if (!(await this.remotes()).includes(remote)) throw new GitError('远端配置已变化，请重新选择基准分支。');
    const source = `refs/heads/${branch}`;
    const ref = `refs/remotes/${remote}/${branch}`;
    await this.git(['check-ref-format', source]);
    await this.git(['check-ref-format', ref]);
    if (await this.queryRef(['symbolic-ref', '--quiet', ref])) {
      throw new GitError('远端跟踪分支是符号引用，请先检查本地 Git 配置。');
    }
    try {
      await this.git(['fetch', '--no-tags', '--no-recurse-submodules', '--no-prune', '--refmap=',
        '--', remote, `${source}:${ref}`]);
    } catch (err) {
      throw remoteError(err, remote);
    }
    return this.git(['rev-parse', '--verify', `${ref}^{commit}`]);
  }

  private async checkHead(expected: CurrentHead): Promise<void> {
    const head = await this.current();
    if (head.gitDir !== expected.gitDir) throw new GitError('仓库已变化，请重新打开分支生成命令。');
    if (head.branch !== expected.branch || head.commitId !== expected.commitId) {
      throw new HeadChanged(head);
    }
    const pending = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer'];
    if (pending.some((path) => existsSync(join(head.gitDir, path)))) {
      throw new GitError('请先完成当前合并、变基或其他 Git 操作，再创建分支。');
    }
  }

  async create(name: string, base: BranchBase, expected: CurrentHead): Promise<string | undefined> {
    await this.checkHead(expected);
    await this.git(['check-ref-format', '--branch', name]);
    const localRef = `refs/heads/${name}`;
    if (name === expected.branch || await this.queryRef(['show-ref', '--verify', '--quiet', localRef]) !== null ||
        await this.queryRef(['symbolic-ref', '--quiet', localRef])) {
      throw new GitError(`本地分支 ${name} 已存在，请修改名称。`);
    }
    const commitId = base.kind === 'remote' ? await this.fetch(base) : expected.commitId;
    if (!commitId) throw new GitError('当前仓库尚无提交，请选择远端基准分支。');
    // 获取远端提交期间用户可能在别处切换了分支，写入前再次核对。
    if (base.kind === 'remote') await this.checkHead(expected);
    try {
      await this.git(['switch', '--no-track', '--no-overwrite-ignore', '-c', name, commitId]);
    } catch (err) {
      // post-checkout 钩子失败时分支可能已经切换，不能把用户送回创建入口。
      const actual = await this.current();
      if (actual.branch === name && actual.commitId === commitId) {
        return `已切换到 ${name}，但 Git 返回错误，请检查仓库状态。`;
      }
      if (err instanceof GitError && /'switch' is not a git command/i.test(err.stderr)) {
        throw new GitError('请升级到支持 git switch 的 Git 版本，或先复制分支名称。');
      }
      if (err instanceof GitError && /would be overwritten|would be lost/i.test(err.stderr)) {
        throw new GitError('切换会覆盖本地修改，请先处理冲突文件，再重新创建。');
      }
      throw new GitError('切换分支失败，请检查仓库状态和分支名称。');
    }
  }
}

export class HeadChanged extends GitError {
  constructor(readonly head: CurrentHead) {
    super('当前分支或提交已变化，请核对创建基准后重新点击「创建并切换」。');
  }
}
