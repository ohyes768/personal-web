'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import DeployBoard from '@/components/DeployBoard';
import InstallTargetManager from '@/components/InstallTargetManager';
import ExportTargetManager from '@/components/ExportTargetManager';
import ProfileScopePicker from '@/components/ProfileScopePicker';
import RegisterGithubDialog from '@/components/RegisterGithubDialog';
import SourceWorkspace, { type Notice } from '@/components/SourceWorkspace';
import TaskProgressDialog from '@/components/TaskProgressDialog';
import {
  checkUpdates,
  cloneGithubCache,
  deleteSkill,
  listSkills,
  listInstallTargets,
  listExportTargets,
  unpublishSkill,
} from '@/lib/api';
import type { TargetKey } from '@/lib/queue';
import { isInstallTarget } from '@/lib/targets';
import { runUnpublishBatch, type UnpublishItem, type UnpublishResult } from '@/lib/batchActions';
import {
  errorBlockClass,
  ghostButton,
  navTabClass,
  okBlockClass,
  segButtonClass,
  solidSecondaryButton,
} from '@/lib/ui';
import type {
  ExportTarget,
  SkillCard,
  TaskSnapshot,
} from '@/lib/types';

type ViewKey = 'manage' | 'board' | 'targets' | 'install-targets';
type SourceTab = 'local' | 'github';

import { InstallTargetsContext, installTargetLabel, type InstallTarget } from '@/lib/installTargets';
import { useDialogBehavior } from '@/lib/useDialogBehavior';

/**
 * 使用指南（2026-12 评审 #10 帮助与文档）：主要工作流 + 键盘路径，一次点开即达。
 * 纯信息弹窗，Esc/遮罩/焦点圈定由 useDialogBehavior 统一提供。
 */
function GuideDialog({ open, onClose, triggerRef }: { open: boolean; onClose: () => void; triggerRef: React.RefObject<HTMLButtonElement | null> }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // enabled=open：组件常驻挂载，只有打开时才捕获触发器焦点 / 圈定焦点，
  // 否则挂载时（关闭态）会把 body 误捕获为"触发器"，关闭后焦点无处归还。
  // triggerRef：点击触发按钮后焦点默认处理落在 body 时，归还目标记为该按钮。
  useDialogBehavior(dialogRef, onClose, { enabled: open, triggerRef });
  if (!open) return null;
  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-40 flex items-center justify-center bg-slate-900/50 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="使用指南"
    >
      <div
        className="relative flex max-h-[85vh] w-full max-w-[640px] flex-col rounded-lg border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <h2 className="text-xl font-semibold text-slate-900">使用指南</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="shrink-0 rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          >
            <svg aria-hidden="true" className="h-5 w-5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m3 3 10 10M13 3 3 13" /></svg>
          </button>
        </header>
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-sm text-slate-700">
          <section>
            <h3 className="mb-1.5 font-medium text-slate-800">主要工作流</h3>
            <ul className="list-disc space-y-1 pl-5">
              <li><strong>发布自研 Skill</strong>：管理看板 → 自研 Skill → 选卡点「安装」→ 预览计划 → 输入管理密码确认。安装到当前 profile（右上选择器切换）。</li>
              <li><strong>安装 / 更新 GitHub Skill</strong>：管理看板 → GitHub Skill →「检查 GitHub 更新」刷新远端版本，卡上出现「有更新」后点「同步缓存」再安装。</li>
              <li><strong>按仓库批量管理</strong>：点合集卡「查看成员」→ 工具条「安装所选 / 更新整个 / 下架整个」；「更多」里有下载合集与添加成员。</li>
              <li><strong>部署核对</strong>：部署看板按 profile 列出已安装 Skill，异常（链接缺失 / 源缺失）行内标注原因。</li>
              <li><strong>目标管理</strong>：安装目标 / 导出目标两个页签分别维护发布与 ZIP 导出去向。</li>
            </ul>
          </section>
          <section>
            <h3 className="mb-1.5 font-medium text-slate-800">键盘</h3>
            <ul className="list-disc space-y-1 pl-5">
              <li><strong>Esc</strong>：关闭当前弹窗（确认类弹窗输入密码中按 Esc 取消；安装进度弹窗按 Esc 转后台，任务不中断）。</li>
              <li><strong>Tab / Shift+Tab</strong>：焦点圈定在打开的弹窗内循环。</li>
              <li><strong>Enter</strong>：在弹窗表单内确认（安装 / 下架 / 删除确认）。</li>
            </ul>
          </section>
          <section>
            <h3 className="mb-1.5 font-medium text-slate-800">状态词</h3>
            <ul className="list-disc space-y-1 pl-5">
              <li>「状态未知」= 本机查不到部署记录，重新安装可恢复。</li>
              <li>「同步缓存」= GitHub 仓库已更新但本机缓存落后，先同步再安装/更新。</li>
              <li>下架后才能删除登记；删除会同时清理本机缓存。</li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

interface PendingUnpublish {
  name: string;
  items: UnpublishItem[];
  results: UnpublishResult[];
}

/** 待同步缓存的 GitHub Skill（缓存缺失，发布前必须先重建缓存）。 */
interface PendingClone {
  skillId: string;
  skillName: string;
}

/** 待删除登记的 GitHub Skill（移除 registry 条目并清理本机缓存）。 */
interface PendingDelete {
  skillId: string;
  skillName: string;
}

/** 进行中的 GitHub 后台任务（登记/Clone，PRD R2/R3），进度弹窗展示其快照。 */
interface ActiveGithubTask {
  taskId: string;
  title: string;
  successNotice: string;
}

function SkillManagerPage() {
  const router = useRouter();
  const searchParams = useSearchParams();

  // 两级导航：URL 是唯一真源，非法值在派生时逐级回退
  const view: ViewKey = searchParams.get('view') === 'install-targets' ? 'install-targets' : searchParams.get('view') === 'board' ? 'board' : searchParams.get('view') === 'targets' ? 'targets' : 'manage';
  const sourceTab: SourceTab = searchParams.get('tab') === 'github' ? 'github' : 'local';
  // 外链直达：?q=<skill 名> 作为技能池搜索框初始值（task-web「涉及 Skill」徽章跳转用）
  const initialQuery = searchParams.get('q') ?? '';
  const agent = (searchParams.get('target') ?? 'hermes') as TargetKey;
  const [installTargets, setInstallTargets] = useState<InstallTarget[]>([]);
  const [installTargetsError, setInstallTargetsError] = useState('');
  const [installTargetsLoading, setInstallTargetsLoading] = useState(true);
  const label = (id: string) => installTargetLabel(installTargets, id);

  function navigate(next: { view?: ViewKey; tab?: SourceTab; agent?: TargetKey }) {
    const p = new URLSearchParams(searchParams.toString());
    const v = next.view ?? view;
    p.set('view', v);
    p.set('target', next.agent ?? agent);
    if (v === 'manage') {
      p.set('tab', next.tab ?? (v === view ? sourceTab : 'local'));
      p.delete('agent');
    } else if (v === 'board') {
      p.delete('agent');
      p.delete('tab');
    } else {
      p.delete('tab');
      p.delete('agent');
    }
    // router.push/replace 的路径不含 basePath（Next 自动前置 /skills）
    router.replace(`/?${p.toString()}`, { scroll: false });
  }

  const [skills, setSkills] = useState<SkillCard[]>([]);
  const [exportTargets, setExportTargets] = useState<ExportTarget[]>([]);
  const [targetsError, setTargetsError] = useState('');
  const [targetsLoading, setTargetsLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [pendingUnpublish, setPendingUnpublish] = useState<PendingUnpublish | null>(null);
  const [pendingClone, setPendingClone] = useState<PendingClone | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [showRegister, setShowRegister] = useState(false);
  const [registerRepository, setRegisterRepository] = useState('');
  const [activeTask, setActiveTask] = useState<ActiveGithubTask | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [showGuide, setShowGuide] = useState(false);
  const guideButtonRef = useRef<HTMLButtonElement>(null);

  const refreshTargets = useCallback(async () => {
    setTargetsLoading(true);
    try {
      setExportTargets((await listExportTargets()).items);
      setTargetsError('');
    } catch (err) {
      setTargetsError(err instanceof Error ? err.message : '加载导出目标失败');
    } finally { setTargetsLoading(false); }
  }, []);

  const refreshInstallTargets = useCallback(async () => {
    setInstallTargetsLoading(true);
    try { setInstallTargets((await listInstallTargets()).items); setInstallTargetsError(''); }
    catch (err) { setInstallTargetsError(err instanceof Error ? err.message : '加载安装目标失败'); }
    finally { setInstallTargetsLoading(false); }
  }, []);

  const refreshSkills = useCallback(async () => {
    try {
      const response = await listSkills();
      setSkills(response.items);
      setLoadError('');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '加载 Skill 列表失败');
    }
  }, []);

  useEffect(() => {
    void refreshSkills().finally(() => setLoading(false));
    void refreshTargets();
    void refreshInstallTargets();
  }, [refreshSkills, refreshTargets, refreshInstallTargets]);

  const refreshAll = useCallback(async () => { await Promise.all([refreshSkills(), refreshTargets(), refreshInstallTargets()]); }, [refreshSkills, refreshTargets, refreshInstallTargets]);

  const localSkills = useMemo(
    () => skills.filter((skill) => skill.source === 'local'),
    [skills]
  );
  const githubSkills = useMemo(
    () => skills.filter((skill) => skill.source === 'github'),
    [skills]
  );

  async function handleCheckUpdates(skillIds: string[] = []) {
    if (checkingUpdates) return;
    setCheckingUpdates(true);
    setNotice(null);
    try {
      const response = await checkUpdates(skillIds);
      // check-updates 是只读端点，检查结果由前端合并进卡片
      setSkills((prev) =>
        prev.map((skill) => {
          const item = response.items.find((i) => i.skill_id === skill.id);
          return item && item.result === 'ok' && item.info
            ? { ...skill, update: item.info }
            : skill;
        })
      );
      const updatable = response.items.filter((i) => i.result === 'ok' && i.info?.has_update);
      setNotice({
        kind: response.items.some(i => i.result !== 'ok') ? 'err' : 'ok',
        text: `检查完成：${updatable.length} 个 Skill 有远端更新${response.items.some(i => i.result !== 'ok') ? `；检查失败：${response.items.filter(i => i.result !== 'ok').map(i => `${i.skill_id}：${i.error}`).join('；')}` : ''}`,
      });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : '检查更新失败',
      });
    } finally {
      setCheckingUpdates(false);
    }
  }

  async function performUnpublish(password: string) {
    if (!pendingUnpublish || pendingUnpublish.items.length === 0 || actionBusy) return;
    setActionBusy(true);
    setActionError('');
    try {
      const results = await runUnpublishBatch(pendingUnpublish.items, item => unpublishSkill(item.skillId, item.target, password));
      const failed = results.filter(item => item.status === 'error');
      setPendingUnpublish(prev => prev ? { ...prev, items: failed,
        results: [...prev.results.filter(old => !results.some(item => item.skillId === old.skillId && item.target === old.target)), ...results] } : null);
      if (failed.length > 0) setActionError(`${failed.length} 项失败，重新确认仅重试失败项`);
      setNotice({ kind: failed.length ? 'err' : 'ok', text: `下架完成：${results.length - failed.length} 项成功，${failed.length} 项失败` });
      await refreshAll();
    } finally {
      setActionBusy(false);
    }
  }

  async function performClone(password: string) {
    if (!pendingClone) {
      return;
    }
    setActionBusy(true);
    setActionError('');
    const { skillId, skillName } = pendingClone;
    try {
      // 同步段只做密码/预检校验；clone 在后台任务执行（PRD R3）
      const created = await cloneGithubCache(skillId, password);
      setPendingClone(null);
      setActiveTask({
        taskId: created.task_id,
        title: `同步缓存「${skillName}」`,
        successNotice: `「${skillName}」缓存已就绪`,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Clone 失败');
    } finally {
      setActionBusy(false);
    }
  }

  async function performDelete(password: string) {
    if (!pendingDelete) {
      return;
    }
    setActionBusy(true);
    setActionError('');
    try {
      await deleteSkill(pendingDelete.skillId, password);
      setPendingDelete(null);
      setNotice({ kind: 'ok', text: `已删除 GitHub Skill「${pendingDelete.skillName}」` });
      await refreshAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <InstallTargetsContext.Provider value={{current: agent, targets: installTargets.filter(t=>!t.removed), error: installTargetsError, loading: installTargetsLoading}}><main className="mx-auto flex h-screen max-w-7xl flex-col gap-3 p-4">
      <header className="flex flex-col gap-2 border-b border-slate-100 pb-3">
        <div className="flex flex-col gap-0.5">
          {/* 站点首页在 basePath 之外，Next Link 会将 / 拼成 /skills。 */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/" className="text-xs text-slate-600 transition-colors hover:text-slate-800">
            ← 返回首页
          </a>
          <div className="flex items-baseline gap-3">
            <h1 className="text-xl font-semibold text-slate-800">Skill 发布管理台</h1>
            <ProfileScopePicker
              current={agent}
              allTargets={installTargets}
              loading={installTargetsLoading}
              error={installTargetsError}
              onSelect={(id) => navigate({ agent: id as TargetKey })}
              onManage={() => navigate({ view: 'install-targets' })}
              onRefresh={() => void refreshInstallTargets()}
            />
            {/* 2026-12 评审 #10：主动帮助入口，一次点开即达 */}
            <button
              ref={guideButtonRef}
              type="button"
              onClick={() => setShowGuide(true)}
              className="ml-auto text-xs text-slate-500 transition-colors hover:text-slate-700"
            >
              指南
            </button>
          </div>
        </div>
        {/* 导航 tab 数据驱动（2026-12 评审 F-一致性）：单一来源，避免 4 份内联重复漂移 */}
        <nav className="flex gap-1" aria-label="视图切换">
          {([
            { key: 'manage', label: '管理看板' },
            { key: 'board', label: '部署看板' },
            { key: 'install-targets', label: '安装目标' },
            { key: 'targets', label: '导出目标' },
          ] as { key: ViewKey; label: string }[]).map((item) => (
            <button
              key={item.key}
              type="button"
              data-active={view === item.key}
              aria-current={view === item.key ? 'page' : undefined}
              onClick={() => navigate({ view: item.key })}
              className={navTabClass}
            >
              {item.label}
            </button>
          ))}
        </nav>
      </header>

      {loadError ? (
        <p className={errorBlockClass} role="alert">
          {loadError}
        </p>
      ) : null}
      {notice ? (
        <p
          className={notice.kind === 'ok' ? okBlockClass : errorBlockClass}
          role="status"
        >
          {notice.text}
        </p>
      ) : null}

      <div className={view === 'install-targets' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}><InstallTargetManager active={view==='install-targets'} targets={installTargets} loading={installTargetsLoading} error={installTargetsError} onRefresh={refreshInstallTargets} onBoard={id=>navigate({view:'board',agent:id})} onNotify={setNotice} /></div>
      <div className={view === 'targets' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}><ExportTargetManager targets={exportTargets} loading={targetsLoading} error={targetsError} onRefresh={refreshTargets} onNotify={setNotice} onManage={()=>navigate({view:'manage'})} /></div>
      {view !== 'targets' && targetsError ? <p role="alert" className={errorBlockClass}>{targetsError}<button type="button" onClick={() => void refreshTargets()} className="ml-3 underline">重试</button></p> : null}

      {/* 管理看板：来源子 segmented + 两个常驻挂载的来源工作区 */}
      <div
        className={
          view === 'manage'
            ? 'flex min-h-0 flex-1 flex-col gap-3'
            : 'hidden'
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex gap-0.5 rounded-md border border-slate-200 bg-slate-50 p-0.5">
            <button
              type="button"
              data-active={sourceTab === 'local'}
              aria-pressed={sourceTab === 'local'}
              onClick={() => navigate({ tab: 'local' })}
              className={segButtonClass}
            >
              自研 Skill
              <span className="ml-1.5 rounded-full border border-slate-200 bg-slate-100 px-1.5 text-xs text-slate-600">
                {localSkills.length}
              </span>
            </button>
            <button
              type="button"
              data-active={sourceTab === 'github'}
              aria-pressed={sourceTab === 'github'}
              onClick={() => navigate({ tab: 'github' })}
              className={segButtonClass}
            >
              GitHub Skill
              <span className="ml-1.5 rounded-full border border-slate-200 bg-slate-100 px-1.5 text-xs text-slate-600">
                {githubSkills.length}
              </span>
            </button>
          </div>
          <div className="flex items-center gap-2">
            {sourceTab === 'local' ? (
              <span className="text-xs text-slate-500">自研 Skill 直接读取源目录，改动即时生效，无需检查更新</span>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void handleCheckUpdates()}
                  disabled={checkingUpdates}
                  className={ghostButton}
                >
                  {checkingUpdates ? '检查中…' : '检查 GitHub 更新'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActionError('');
                    setRegisterRepository('');
                    setShowRegister(true);
                  }}
                  className={solidSecondaryButton}
                >
                  新增 GitHub Skill
                </button>
              </>
            )}
          </div>
        </div>

        <div className={sourceTab === 'local' ? 'flex min-h-0 flex-1' : 'hidden'}>
          <SourceWorkspace
            source="local"
            skills={localSkills}
            initialQuery={initialQuery}
            loading={loading}
            onRefresh={refreshAll}
            exportTargets={exportTargets}
            targetsError={targetsLoading ? '导出目标加载中…' : targetsError}
            onManageTargets={() => navigate({ view: 'targets' })}
            onNotify={setNotice}
            onClone={(skillId, skillName) => {
              setActionError('');
              setPendingClone({ skillId, skillName });
            }}
            onDelete={(skill) => {
              setActionError('');
              setPendingDelete({ skillId: skill.id, skillName: skill.name });
            }}
            onUnpublish={(skillId, skillName, targets) => {
              setActionError('');
              setPendingUnpublish({ name: skillName, items: targets.map(target => ({ skillId, skillName, target })), results: [] });
            }}
            onUnpublishCollection={(name, members, target) => {
              setActionError('');
              setPendingUnpublish({ name, items: members.map(skill => ({ skillId: skill.id, skillName: skill.name, target })), results: [] });
            }}
            currentView={view}
          />
        </div>
        <div className={sourceTab === 'github' ? 'flex min-h-0 flex-1' : 'hidden'}>
          <SourceWorkspace
            source="github"
            initialQuery={initialQuery}
            onAddMembers={(repository) => {
              setActionError('');
              setRegisterRepository(repository);
              setShowRegister(true);
            }}
            checkingUpdates={checkingUpdates}
            onCheckUpdates={handleCheckUpdates}
            skills={githubSkills}
            loading={loading}
            onRefresh={refreshAll}
            exportTargets={exportTargets}
            targetsError={targetsLoading ? '导出目标加载中…' : targetsError}
            onManageTargets={() => navigate({ view: 'targets' })}
            onNotify={setNotice}
            onClone={(skillId, skillName) => {
              setActionError('');
              setPendingClone({ skillId, skillName });
            }}
            onDelete={(skill) => {
              setActionError('');
              setPendingDelete({ skillId: skill.id, skillName: skill.name });
            }}
            onUnpublish={(skillId, skillName, targets) => {
              setActionError('');
              setPendingUnpublish({ name: skillName, items: targets.map(target => ({ skillId, skillName, target })), results: [] });
            }}
            onUnpublishCollection={(name, members, target) => {
              setActionError('');
              setPendingUnpublish({ name, items: members.map(skill => ({ skillId: skill.id, skillName: skill.name, target })), results: [] });
            }}
            currentView={view}
          />
        </div>
      </div>

      {/* 部署看板 */}
      <div className={view === 'board' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
        <DeployBoard
          skills={skills}
          agent={agent}
          onAgentChange={(next) => navigate({ agent: next })}
          onUnpublishCollection={(name, members, target) => {
            setActionError('');
            setPendingUnpublish({ name, items: members.map(skill => ({ skillId: skill.id, skillName: skill.name, target })), results: [] });
          }}
          onUnpublish={(skillId, skillName, target) => {
            setActionError('');
            setPendingUnpublish({ name: skillName, items: [{ skillId, skillName, target }], results: [] });
          }}
        />
      </div>

      {pendingUnpublish ? (
        <ConfirmActionDialog
          title={pendingUnpublish.items.length ? '确认下架' : '下架结果'}
          description={
            <div className="space-y-2">
              <p>「{pendingUnpublish.name}」：待下架 {pendingUnpublish.items.length} 项，只移除所列 profile 的技能链接。</p>
              <ul className="space-y-1 text-xs">{pendingUnpublish.items.map(item => <li key={`${item.skillId}-${item.target}`}>{item.skillName} → {label(item.target)}</li>)}</ul>
              {pendingUnpublish.results.length ? <ul className="space-y-1 text-xs">{pendingUnpublish.results.map(item => (
                <li key={`${item.skillId}-${item.target}`} className={item.status === 'error' ? 'text-rose-700' : 'text-emerald-700'}>
                  {item.skillName} → {label(item.target)}：{item.status === 'success' ? '成功' : item.error}
                </li>
              ))}</ul> : null}
            </div>
          }
          confirmLabel={pendingUnpublish.results.length ? '重试失败项' : '确认下架'}
          completed={pendingUnpublish.items.length === 0}
          busy={actionBusy}
          error={actionError}
          onConfirm={(password) => void performUnpublish(password)}
          onCancel={() => setPendingUnpublish(null)}
        />
      ) : null}

      {pendingClone ? (
        <ConfirmActionDialog
          title="确认同步缓存"
          description={
            <div><p>
              将从 GitHub 拉取「{pendingClone.skillName}
              」的仓库到本机缓存目录（共享缓存更新会影响同仓库所有已安装 profile 的内容）。
              大仓库经代理可能需要数分钟，请耐心等待。
            </p><ul className="mt-2 text-xs text-amber-700">{skills.filter(s => s.repository === skills.find(s => s.id === pendingClone.skillId)?.repository).flatMap(s => Object.entries(s.deployments).filter(([target,d]) => isInstallTarget(target) && d.status === 'active').map(([target]) => <li key={`${s.id}:${target}`}>共享缓存影响：{s.name} → {label(target)}</li>))}</ul></div>
          }
          confirmLabel="开始同步"
          busy={actionBusy}
          error={actionError}
          onConfirm={(password) => void performClone(password)}
          onCancel={() => setPendingClone(null)}
        />
      ) : null}

      {pendingDelete ? (
        <ConfirmActionDialog
          title="确认删除 Skill"
          description={
            <p>
              将移除「{pendingDelete.skillName}
              」的登记条目并删除本机缓存（不影响已发布目标；已有
              active 部署时需先下架）。此操作通过 Git 提交全局生效。
            </p>
          }
          confirmLabel="确认删除"
          danger
          busy={actionBusy}
          error={actionError}
          onConfirm={(password) => void performDelete(password)}
          onCancel={() => setPendingDelete(null)}
        />
      ) : null}

      {showRegister ? (
        <RegisterGithubDialog
          initialRepository={registerRepository}
          existingSkills={githubSkills}
          onRefresh={refreshAll}
          busy={actionBusy}
          error={actionError}
          onCancel={() => setShowRegister(false)}
        />
      ) : null}

      {activeTask ? (
        <TaskProgressDialog
          taskId={activeTask.taskId}
          title={activeTask.title}
          onDone={(task: TaskSnapshot) => {
            setActiveTask(null);
            if (task.results.length > 0) {
              // 批量登记：notice 按逐项成败统计（部分成功时提示 err 引导复查）
              const ok = task.results.filter((item) => item.status === 'success').length;
              setNotice({
                kind: ok === task.results.length ? 'ok' : 'err',
                text: `批量登记完成：${ok}/${task.results.length} 项成功`,
              });
            } else {
              setNotice({ kind: 'ok', text: activeTask.successNotice });
            }
            void refreshSkills();
          }}
          onClose={() => setActiveTask(null)}
        />
      ) : null}

      <GuideDialog open={showGuide} triggerRef={guideButtonRef} onClose={() => setShowGuide(false)} />
    </main></InstallTargetsContext.Provider>
  );
}

/** useSearchParams 在静态渲染下要求 Suspense 边界（Next.js 15）。 */
export default function Page() {
  return (
    <Suspense fallback={<main className="p-6 text-sm text-slate-500">加载中…</main>}>
      <SkillManagerPage />
    </Suspense>
  );
}
