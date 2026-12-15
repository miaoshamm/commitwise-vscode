import * as vscode from 'vscode';
import { baseName, BranchBase, BranchService, CurrentHead, RemoteBranch } from '../infra/git/branchService';

interface BranchItem extends vscode.QuickPickItem {
  base?: BranchBase;
}

/** 仅打开和刷新时查询服务器。搜索只过滤本次已加载的列表。 */
export async function pickBranchBase(
  service: BranchService, head: CurrentHead, selected: BranchBase,
): Promise<BranchBase | undefined> {
  const picker = vscode.window.createQuickPick<BranchItem>();
  const refresh = { iconPath: new vscode.ThemeIcon('refresh'), tooltip: '刷新远端分支' };
  picker.title = `创建自 · ${baseName(selected)}`;
  picker.placeholder = '搜索分支名称、日期编号或远端名称';
  picker.buttons = [refresh];
  picker.ignoreFocusOut = true;
  const groups = new Map<string, RemoteBranch[]>();
  const failures = new Map<string, string>();
  let controller: AbortController | undefined;

  const render = () => {
    const query = picker.value.trim().toLowerCase();
    const items: BranchItem[] = [];
    const active = picker.activeItems[0]?.base;
    const matches = (base: BranchBase) => baseName(base).toLowerCase().includes(query);
    if (matches(head)) {
      const description = head.commitId ? `当前提交 · ${head.commitId.slice(0, 8)}` : '尚无提交';
      items.push({ label: baseName(head), description, base: head, alwaysShow: true });
    }
    for (const [remote, branches] of groups) {
      const matching = branches.filter(matches);
      if (!matching.length) continue;
      items.push({ kind: vscode.QuickPickItemKind.Separator, label: `远端分支 · ${remote}` });
      for (const base of matching) {
        const chosen = selected.kind === 'remote' && selected.remote === remote && selected.branch === base.branch;
        items.push({ label: baseName(base), description: chosen ? '已选基准' : undefined, base, alwaysShow: true });
      }
    }
    if (!picker.busy && !items.length && query) items.push({ label: '未找到匹配的分支', alwaysShow: true });
    if (!picker.busy && !query && !failures.size && ![...groups.values()].some((branches) => branches.length)) {
      items.push({ label: groups.size ? '远端暂无分支' : '当前仓库未配置远端' });
    }
    for (const label of failures.values()) items.push({ label, alwaysShow: true });
    picker.items = items;
    const previous = items.find((item) => item.base && item.base === active);
    if (previous) picker.activeItems = [previous];
  };

  const load = async () => {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    groups.clear();
    failures.clear();
    picker.busy = true;
    render();
    try {
      const remotes = await service.remotes(signal);
      if (signal.aborted) return;
      for (const remote of remotes) groups.set(remote, []);
      await Promise.all(remotes.map(async (remote) => {
        try {
          const branches = await service.list(remote, signal);
          if (!signal.aborted) groups.set(remote, branches);
        } catch (err) {
          if (!signal.aborted) failures.set(remote, (err as Error).message);
        }
        if (!signal.aborted) render();
      }));
    } catch (err) {
      if (!signal.aborted) failures.set('', (err as Error).message);
    } finally {
      if (!signal.aborted) {
        picker.busy = false;
        render();
      }
    }
  };

  try {
    return await new Promise<BranchBase | undefined>((resolve) => {
      picker.onDidChangeValue(render);
      picker.onDidTriggerButton(() => void load());
      picker.onDidAccept(() => {
        const base = picker.selectedItems[0]?.base;
        if (base) resolve(base);
      });
      picker.onDidHide(() => resolve(undefined));
      picker.show();
      void load();
    });
  } finally {
    controller?.abort();
    picker.dispose();
  }
}
