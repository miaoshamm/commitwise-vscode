import * as vscode from 'vscode';
import {
  branchMessages, branchNameError, BranchRequest, BranchType, branchTypes, buildBranchName, localDateCode, versionPattern,
} from '../domain/branch/branchName';
import { callModel } from '../infra/ai/callModel';
import { AiError } from '../infra/ai/types';
import { baseName, BranchBase, BranchService, CurrentHead, HeadChanged } from '../infra/git/branchService';
import { pickRepository } from '../infra/git/repoLocator';
import { pickBranchBase } from '../ui/branchPicker';
import { AppDeps, loadModelConfig } from './context';
import { repoNameOf } from './promptBuilder';

type PreviewAction = 'input' | 'generate' | 'copy' | 'create' | 'base' | 'edit';
interface PreviewItem extends vscode.QuickPickItem {
  action: PreviewAction;
}

function baseItem(base: BranchBase): PreviewItem {
  return { label: `$(git-branch) 创建自 ${baseName(base)}`, description: '选择或搜索远端分支', action: 'base' };
}

async function readRequest(
  service: BranchService, repository: string, head: CurrentHead, base: BranchBase, previous?: BranchRequest,
): Promise<{ request: BranchRequest; base: BranchBase } | undefined> {
  const types = (Object.keys(branchTypes) as BranchType[]).map((type) => ({
    label: type === 'auto' ? '$(sparkle) 自动识别' : type + '/',
    description: type === 'auto' ? '' : branchTypes[type],
    type,
  }));
  for (;;) {
    const picked = await vscode.window.showQuickPick([types[0], baseItem(base), ...types.slice(1)], {
      title: `${repository} · 生成分支名称`, placeHolder: '选择分支类型，或更改创建基准',
      matchOnDescription: true, ignoreFocusOut: true,
    });
    if (!picked) return;
    if (!('type' in picked)) {
      base = await pickBranchBase(service, head, base) ?? base;
      continue;
    }
    const type = picked.type;
    const options = { title: `${repository} · ${branchTypes[type]} · 创建自 ${baseName(base)}`, ignoreFocusOut: true };
    if (type === 'release') {
      const version = await vscode.window.showInputBox({
        ...options, prompt: '发布版本号', placeHolder: '1.2.0 或 v1.2.0',
        value: previous?.type === 'release' ? previous.version : '',
        validateInput: (value) => versionPattern.test(value) ? undefined : '请填写三段数字版本号，如 1.2.0',
      });
      return version ? { request: { type, version }, base } : undefined;
    }
    const last = previous?.type !== 'release' ? previous : undefined;
    const description = await vscode.window.showInputBox({
      ...options, prompt: '功能描述', placeHolder: '例如，修复登录页面验证码错误', value: last?.description,
      validateInput: (value) => value.trim() ? undefined : '请填写功能描述',
    });
    if (description === undefined) return;
    return { request: { type, description: description.trim(), dateCode: localDateCode() }, base };
  }
}

async function suggest(
  deps: AppDeps, root: string, head: CurrentHead, request: BranchRequest,
): Promise<string | undefined> {
  if (request.type === 'release') return buildBranchName(request, '');
  const config = await loadModelConfig(deps, root);
  if (!config) return;
  const controller = deps.cancellation.begin();
  deps.statusBar.startRequesting('生成分支名称');
  try {
    return await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'CommitCraft · 生成分支名称', cancellable: true },
      async (_progress, token) => {
        const sub = token.onCancellationRequested(() => controller.abort());
        try {
          const { stdout } = await deps.runner.exec(['ls-files', '-z', '--cached'], root, controller.signal);
          const messages = branchMessages(request, repoNameOf(root), head.branch, stdout, config.diff);
          const result = await callModel({ config, messages, signal: controller.signal, logger: deps.logger });
          if (controller.signal.aborted) return;
          const name = buildBranchName(request, result.text);
          if (!name) void vscode.window.showWarningMessage('模型未返回规范分支名，请手动编辑或重新生成。');
          return name;
        } finally {
          sub.dispose();
        }
      },
    );
  } catch (err) {
    if (!controller.signal.aborted) {
      void vscode.window.showErrorMessage(err instanceof AiError ? err.toUserMessage() : (err as Error).message);
    }
  } finally {
    deps.cancellation.end(controller);
    if (!deps.cancellation.active) deps.statusBar.idle();
  }
}

export async function generateBranchName(deps: AppDeps, target?: vscode.Uri): Promise<void> {
  const repo = await pickRepository(deps.runner, target);
  if (!repo) {
    void vscode.window.showWarningMessage('请在工作区打开并选择一个 Git 仓库。');
    return;
  }
  const service = new BranchService(deps.runner, repo.root);
  const repository = repoNameOf(repo.root);
  let head = await service.current();
  let base: BranchBase = head;
  let request: BranchRequest | undefined;
  let name = '';
  let action: PreviewAction = 'input';

  for (;;) {
    if (!request || action === 'input') {
      const input = await readRequest(service, repository, head, base, request);
      if (input) {
        request = input.request;
        base = input.base;
        name = '';
        action = 'generate';
      } else if (!request) return;
    }
    if (action === 'generate') {
      const next: BranchRequest = request.type === 'release' ? request : { ...request, dateCode: localDateCode() };
      const generated = await suggest(deps, repo.root, head, next);
      if (request.type !== 'release' && deps.cancellation.active) return;
      if (generated || !name) request = next;
      if (generated) name = generated;
    }

    const actions: PreviewItem[] = [];
    if (name && !branchNameError(name, request)) {
      actions.push({ action: 'copy', label: '$(copy) 复制名称', description: name });
      if (base.commitId) {
        actions.push({ action: 'create', label: '$(git-branch) 创建并切换', description: `${baseName(base)} → ${name}` });
      }
    }
    actions.push({ action: 'edit', label: '$(edit) 编辑分支名称', description: name });
    if (request.type !== 'release') actions.push({ action: 'generate', label: '$(refresh) 重新生成' });
    actions.push(baseItem(base), {
      action: 'input', label: '修改输入',
      description: request.type === 'release' ? request.version : request.description,
    });
    const picked: PreviewItem | undefined = await vscode.window.showQuickPick(actions, {
      title: `${repository} · 创建自 ${baseName(base)}${base.kind === 'current' && head.branch && head.commitId ? ' · ' + head.commitId.slice(0, 8) : ''}`,
      placeHolder: base.commitId ? name || '重新生成或手动输入分支名' : '当前仓库尚无提交，可选择远端基准分支',
      ignoreFocusOut: true,
    });
    if (!picked) return;
    action = picked.action;
    if (action === 'base') {
      base = await pickBranchBase(service, head, base) ?? base;
    } else if (action === 'edit') {
      const current = request;
      const edited = await vscode.window.showInputBox({
        title: '编辑分支名称', value: name, ignoreFocusOut: true,
        placeHolder: current.type === 'release' ? 'release/v1.2.0' : `${current.type === 'auto' ? 'feat' : current.type}/${current.dateCode}-user-profile`,
        validateInput: (value) => branchNameError(value, current),
      });
      if (edited) {
        name = edited;
        if (request.type === 'release') request.version = name.slice('release/'.length);
      }
    } else if (action === 'copy') {
      await vscode.env.clipboard.writeText(name);
      void vscode.window.showInformationMessage('已复制分支名称。');
      return;
    } else if (action === 'create') {
      let warning: string | undefined;
      try {
        warning = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `从 ${baseName(base)} 创建并切换到 ${name}` },
          () => service.create(name, base, head),
        );
      } catch (err) {
        if (err instanceof HeadChanged) {
          head = err.head;
          if (base.kind === 'current') base = head;
        }
        void vscode.window.showErrorMessage((err as Error).message);
        continue;
      }
      try {
        await repo.refresh?.();
        if (warning) void vscode.window.showWarningMessage(warning);
        else void vscode.window.showInformationMessage(`已从 ${baseName(base)} 创建并切换到 ${name}`);
      } catch (err) {
        void vscode.window.showWarningMessage(`已切换到 ${name}，刷新 Git 状态失败：${(err as Error).message}`);
      }
      return;
    }
  }
}
