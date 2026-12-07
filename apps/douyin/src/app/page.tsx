'use client';

import { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { Loading } from '@/components/shared-ui/Loading';
import { VideoCard } from '@/components/VideoCard';
import { VideoModal } from '@/components/VideoModal';
import { RssSubscribe } from '@/components/RssSubscribe';
import { SchedulerModal } from '@/components/SchedulerModal';
import { ConfirmDialog } from '@/components/shared-ui/ConfirmDialog';
import { Toast } from '@/components/shared-ui/Toast';
import {
  useDouyinVideos,
  usePendingCount,
  useAsyncProcess,
  useVideoActions,
  useToast,
} from '@/lib/hooks';
import { douyinApi } from '@/lib/api';
import type { VideoInfo } from '@/lib/types';

/** 把底层错误翻译成用户能懂的中文（不泄漏 HTTP/状态码细节） */
function friendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const m = raw.match(/status:\s*(\d+)/i);
  if (m) {
    const code = Number(m[1]);
    if (code === 500 || code === 502 || code === 503 || code === 504) {
      return '后端服务暂时不可用（可能未启动或在重启）';
    }
    if (code === 404) {
      return '后端接口不存在（后端版本与页面不匹配，或后端未启动）';
    }
    if (code === 401 || code === 403) {
      return '没有访问权限';
    }
    // 其余状态码：中文兜底，不泄漏原始英文串
    return '后端返回了异常响应（' + code + '），请稍后重试';
  }
  if (/fetch|Failed to fetch|NetworkError/i.test(raw)) {
    return '无法连接后端服务，请确认服务已启动';
  }
  return raw || '未知错误';
}

type DeleteKind = 'record' | 'withFile';

export default function DouyinPage() {
  // Modal 状态
  const [selectedVideo, setSelectedVideo] = useState<VideoInfo | null>(null);
  const [schedulerOpen, setSchedulerOpen] = useState(false);

  // 数据获取
  const {
    videos,
    totalCount,
    loading,
    refreshing,
    error,
    refetch: refetchVideos,
  } = useDouyinVideos();

  const { pendingCount, pendingError, refetch: refetchPendingCount } = usePendingCount();

  const { toast, showToast } = useToast();

  // 处理完成回调（稳定引用）
  const handleProcessComplete = useCallback(() => {
    refetchVideos(true);
    refetchPendingCount();
  }, [refetchVideos, refetchPendingCount]);

  // 处理任务
  const { processing, processMessage, startProcess } = useAsyncProcess(handleProcessComplete);

  // 操作完成回调（稳定引用）
  const handleActionComplete = useCallback(() => {
    setSelectedVideo(null);
    refetchVideos(true);
    refetchPendingCount();
  }, [refetchVideos, refetchPendingCount]);

  // 视频操作
  const { deleteRecord, deleteWithFile, loading: actionLoading } = useVideoActions(
    handleActionComplete,
  );

  // 打开视频详情
  const handleOpenVideo = useCallback((video: VideoInfo) => {
    setSelectedVideo(video);
  }, []);

  const handleCloseModal = useCallback(() => {
    setSelectedVideo(null);
  }, []);

  // ---- 首访一次性提示（H10）：localStorage 记住，可关闭 ----
  const [hintDismissed, setHintDismissed] = useState(false);
  useEffect(() => {
    if (typeof window !== 'undefined' && localStorage.getItem('douyin_hint_seen')) {
      setHintDismissed(true);
    }
  }, []);
  const dismissHint = useCallback(() => {
    try {
      localStorage.setItem('douyin_hint_seen', '1');
    } catch {
      /* 隐私模式下忽略 */
    }
    setHintDismissed(true);
  }, []);

  // ---- 删除（列表 + 弹框共用，先走自研确认弹层，再执行 + toast 回执） ----
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    title: string;
    kind: DeleteKind;
    meta: {
      author?: string;
      description?: string;
      video_publish_time?: string;
    } | null;
  } | null>(null);

  const requestDelete = useCallback(
    (
      videoId: string,
      title: string,
      kind: DeleteKind,
      meta: {
        author?: string;
        description?: string;
        video_publish_time?: string;
      } | null = null,
    ) => {
      setDeleteTarget({ id: videoId, title, kind, meta });
    },
    [],
  );

  // 「删除记录」的撤销：原始音频保留着，重新入队即可，下次识别自动重跑
  const undoDelete = useCallback(
    async (
      id: string,
      title: string,
      meta: {
        author?: string;
        description?: string;
        video_publish_time?: string;
      } | null,
    ) => {
      try {
        await douyinApi.markPending(id, {
          title,
          author: meta?.author,
          description: meta?.description,
          video_publish_time: meta?.video_publish_time,
        });
        refetchVideos(true);
        refetchPendingCount();
        showToast(
          { kind: 'success', message: `已撤销：「${title}」重新加入识别队列` },
          4000,
        );
      } catch (err) {
        console.error('撤销删除失败:', err);
        showToast(
          { kind: 'error', message: `撤销失败：${friendlyError(err)}` },
          5000,
        );
      }
    },
    [refetchVideos, refetchPendingCount, showToast],
  );

  const runDelete = useCallback(async () => {
    if (!deleteTarget || actionLoading) return;
    const { id, title, kind, meta } = deleteTarget;
    try {
      if (kind === 'record') {
        await deleteRecord(id);
      } else {
        await deleteWithFile(id);
      }
      showToast(
        kind === 'record'
          ? {
              kind: 'success',
              message: `已删除「${title}」的记录（原始文件保留）`,
              actionLabel: '撤销',
              onAction: () => void undoDelete(id, title, meta),
            }
          : {
              kind: 'success',
              message: `已删除「${title}」的记录与原始文件`,
            },
        kind === 'record' ? 8000 : 4000,
      );
      setDeleteTarget(null);
    } catch (err) {
      console.error('删除失败:', err);
      showToast(
        { kind: 'error', message: `删除失败：${friendlyError(err)}` },
        5000,
      );
    }
  }, [deleteTarget, actionLoading, deleteRecord, deleteWithFile, showToast, undoDelete]);

  // 列表删除（卡片按钮）
  const handleDeleteRecord = useCallback(
    (videoId: string) => {
      const v = videos.find((x) => x.aweme_id === videoId);
      requestDelete(videoId, v?.title || '这条视频', 'record', v ?? null);
    },
    [videos, requestDelete],
  );

  const handleDeleteWithFile = useCallback(
    (videoId: string) => {
      const v = videos.find((x) => x.aweme_id === videoId);
      requestDelete(videoId, v?.title || '这条视频', 'withFile', v ?? null);
    },
    [videos, requestDelete],
  );

  // 弹框内删除（不自动关闭弹框：由 handleActionComplete 关闭）
  const handleModalDeleteRecord = useCallback(
    (videoId: string) => {
      const v = selectedVideo ?? videos.find((x) => x.aweme_id === videoId);
      requestDelete(videoId, v?.title || '这条视频', 'record', v ?? null);
    },
    [selectedVideo, videos, requestDelete],
  );

  const handleModalDeleteWithFile = useCallback(
    (videoId: string) => {
      const v = selectedVideo ?? videos.find((x) => x.aweme_id === videoId);
      requestDelete(videoId, v?.title || '这条视频', 'withFile', v ?? null);
    },
    [selectedVideo, videos, requestDelete],
  );

  // ---- 状态过滤（H7 视图定制，localStorage 记住） ----
  type StatusFilter = 'all' | 'unread' | 'failed';
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  useEffect(() => {
    const saved = localStorage.getItem('douyin_status_filter');
    if (saved === 'unread' || saved === 'failed') setStatusFilter(saved);
  }, []);
  const applyStatusFilter = useCallback((f: StatusFilter) => {
    setStatusFilter(f);
    setCursorIdx(-1);
    try {
      localStorage.setItem('douyin_status_filter', f);
    } catch {
      /* 隐私模式下忽略 */
    }
  }, []);

  // ---- 排序（H7 效率项，localStorage 记住） ----
  type SortKey = 'latest' | 'oldest' | 'author';
  const [sortKey, setSortKey] = useState<SortKey>('latest');
  useEffect(() => {
    const saved = localStorage.getItem('douyin_sort');
    if (saved === 'oldest' || saved === 'author') setSortKey(saved);
  }, []);
  const applySort = useCallback((k: SortKey) => {
    setSortKey(k);
    setCursorIdx(-1);
    try {
      localStorage.setItem('douyin_sort', k);
    } catch {
      /* 隐私模式下忽略 */
    }
  }, []);

  // ---- 搜索（标题/作者，纯前端过滤） ----
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => {
    let list = videos;
    if (statusFilter !== 'all') {
      list = list.filter((v) => v.status === statusFilter);
    }
    const q = query.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (v) =>
          v.title?.toLowerCase().includes(q) ||
          v.author?.toLowerCase().includes(q),
      );
    }
    if (sortKey === 'oldest') list = [...list].reverse();
    else if (sortKey === 'author')
      list = [...list].sort((a, b) =>
        (a.author || '').localeCompare(b.author || '', 'zh-CN'),
      );
    return list;
  }, [videos, query, statusFilter, sortKey]);

  // ---- 批量选择（H7 效率项）：仅支持批量删记录（保留原始文件，可整体撤销） ----
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const toggleBatchMode = useCallback(() => {
    setBatchMode((m) => !m);
    setSelectedIds(new Set());
    setCursorIdx(-1);
  }, []);
  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const selectedVideos = useMemo(
    () => filtered.filter((v) => selectedIds.has(v.aweme_id)),
    [filtered, selectedIds],
  );

  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const runBatchDelete = useCallback(async () => {
    if (batchDeleting) return;
    const targets = selectedVideos;
    if (targets.length === 0) return;
    setBatchDeleting(true);
    try {
      const results = await Promise.allSettled(
        targets.map((v) => deleteRecord(v.aweme_id)),
      );
      const okIds = targets.filter((_, i) => results[i].status === 'fulfilled');
      const failed = targets.length - okIds.length;
      setBatchMode(false);
      setSelectedIds(new Set());
      setBatchDeleteOpen(false);
      refetchVideos(true);
      refetchPendingCount();
      if (okIds.length > 0) {
        showToast(
          {
            kind: 'success',
            message:
              failed > 0
                ? `已删除 ${okIds.length} 条记录，${failed} 条失败（原始文件保留）`
                : `已删除 ${okIds.length} 条记录（原始文件保留）`,
            actionLabel: '撤销',
            onAction: async () => {
              // 整体撤销：重新入队（wav 都在，ASR 重跑）
              try {
                await Promise.allSettled(
                  okIds.map((v) =>
                    douyinApi.markPending(v.aweme_id, {
                      title: v.title ?? '',
                      author: v.author,
                      description: v.description,
                      video_publish_time: v.video_publish_time,
                    }),
                  ),
                );
                refetchVideos(true);
                refetchPendingCount();
                showToast(
                  {
                    kind: 'success',
                    message: `已撤销：${okIds.length} 条记录重新加入识别队列`,
                  },
                  4000,
                );
              } catch (err) {
                console.error('批量撤销失败:', err);
                showToast(
                  { kind: 'error', message: `撤销失败：${friendlyError(err)}` },
                  5000,
                );
              }
            },
          },
          8000,
        );
      } else if (failed > 0) {
        showToast(
          { kind: 'error', message: '批量删除失败，请稍后重试' },
          5000,
        );
      }
    } catch (err) {
      console.error('批量删除失败:', err);
      showToast(
        { kind: 'error', message: `批量删除失败：${friendlyError(err)}` },
        5000,
      );
    } finally {
      setBatchDeleting(false);
    }
  }, [
    batchDeleting,
    selectedVideos,
    deleteRecord,
    refetchVideos,
    refetchPendingCount,
    showToast,
  ]);

  const processButtonTitle = pendingError
    ? '待处理数量暂不可用（后端未连通）'
    : pendingCount > 0
      ? `识别 ${pendingCount} 个待处理视频`
      : '没有待处理的视频';

  // ---- 键盘加速（H7）：/ 聚焦搜索，↑/↓ 切卡片，Enter 打开 ----
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [cursorIdx, setCursorIdx] = useState(-1);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());

  const modalOpen =
    selectedVideo !== null || schedulerOpen || deleteTarget !== null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing =
        t instanceof HTMLInputElement ||
        t instanceof HTMLTextAreaElement ||
        (t && t.isContentEditable);
      if (typing || modalOpen || loading) return;

      if (e.key === '/') {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (filtered.length === 0) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setCursorIdx((cur) => {
          const next =
            e.key === 'ArrowDown'
              ? cur >= filtered.length - 1
                ? cur
                : cur + 1
              : cur <= 0
                ? 0
                : cur - 1;
          const el = cardRefs.current.get(filtered[next]?.aweme_id);
          el?.scrollIntoView({ block: 'nearest' });
          return next;
        });
      } else if (e.key === 'Enter' && cursorIdx >= 0) {
        e.preventDefault();
        const v = filtered[cursorIdx];
        if (v) {
          if (batchMode) toggleSelect(v.aweme_id);
          else handleOpenVideo(v);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modalOpen, loading, filtered, cursorIdx, batchMode, toggleSelect, handleOpenVideo]);

  return (
    <main className="min-h-screen bg-paper text-ink">
      <div className="max-w-[960px] mx-auto px-6 sm:px-8 py-10 sm:py-12 pb-20">
        {/* 头部导航 */}
        <header className="flex flex-wrap justify-between items-center gap-5 mb-12 pb-6 border-b border-rule">
          <a
            href="/"
            className="font-ui text-ink-muted hover:text-ink text-[14px] transition-colors no-underline whitespace-nowrap"
          >
            ← 返回首页
          </a>
          <h1 className="font-serif-cn font-bold text-[20px] sm:text-[22px] text-ink-strong flex-1 text-center order-first sm:order-none basis-full sm:basis-auto tracking-wide text-balance">
            抖音视频文字稿
          </h1>
          <div className="flex items-center gap-2 ml-auto">
            <button
              onClick={() => setSchedulerOpen(true)}
              className="font-ui w-10 h-10 flex items-center justify-center rounded-md border border-rule text-ink-muted hover:border-ink-soft hover:text-ink transition-all cursor-pointer"
              title="定时任务管理"
              aria-label="定时任务管理"
            >
              <svg
                className="w-4 h-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                />
              </svg>
            </button>
            <RssSubscribe />
            <button
              onClick={startProcess}
              disabled={processing || pendingError || (pendingCount === 0 && !loading)}
              className={`font-ui px-3.5 py-2 rounded-md text-[13px] cursor-pointer transition-all inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed ${
                pendingCount > 0 && !pendingError
                  ? 'border border-accent text-accent-text bg-accent/[0.04] hover:bg-accent hover:text-paper'
                  : 'border border-rule text-ink bg-paper'
              }`}
              title={processButtonTitle}
            >
              <svg
                className={`w-4 h-4 ${processing ? 'animate-spin' : ''}`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                />
              </svg>
              {processing
                ? '识别中…'
                : pendingError
                  ? '待处理 (?)'
                  : pendingCount > 0
                    ? `识别 (${pendingCount})`
                    : '全部已处理'}
            </button>
          </div>
        </header>

        {/* 首访一次性提示（localStorage 记住，可关闭） */}
        {!hintDismissed && (
          <div className="font-ui mb-6 flex items-center justify-between gap-3 p-3.5 bg-paper-card border border-rule rounded-md text-[13px] text-ink-muted">
            <span>
              键盘：<kbd className="px-1.5 py-0.5 rounded border border-rule bg-paper text-[11px]">/</kbd> 搜索 ·{' '}
              <kbd className="px-1.5 py-0.5 rounded border border-rule bg-paper text-[11px]">↑</kbd>
              <kbd className="px-1.5 py-0.5 rounded border border-rule bg-paper text-[11px] mx-0.5">↓</kbd> 切换视频 ·{' '}
              <kbd className="px-1.5 py-0.5 rounded border border-rule bg-paper text-[11px]">Enter</kbd> 打开
            </span>
            <button
              onClick={dismissHint}
              aria-label="不再显示此提示"
              className="text-ink-soft hover:text-ink cursor-pointer shrink-0"
            >
              ✕
            </button>
          </div>
        )}

        {/* 处理状态提示（持久显示，直到处理真正结束） */}
        {processMessage && (
          <div
            role="status"
            className="font-ui mb-6 p-4 bg-paper-deep border-l-[3px] border-l-accent rounded-r-md text-ink-muted text-[14px] flex items-center gap-3"
          >
            <svg
              className="w-4 h-4 animate-spin text-accent shrink-0"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
              />
            </svg>
            {processMessage}
          </div>
        )}

        {/* 错误提示：中文映射 + 重试 */}
        {error && (
          <div className="font-ui mb-8 p-4 bg-danger/10 border border-danger/30 rounded-lg text-danger text-[14px]">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <span>{friendlyError(new Error(error))}</span>
              <button
                onClick={() => refetchVideos(true)}
                className="px-3 py-1.5 rounded-md border border-danger text-danger text-[13px] hover:bg-danger hover:text-paper transition-all cursor-pointer shrink-0"
              >
                重试
              </button>
            </div>
          </div>
        )}

        {/* 加载状态 */}
        {loading && <Loading />}

        {/* 列表工具行：状态过滤 + 搜索 + 总数 + 刷新 */}
        {!loading && videos.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 mb-5 font-ui">
            <div className="flex items-center gap-0.5 rounded-md border border-rule bg-paper-card p-0.5" role="group" aria-label="按状态筛选">
              {([
                ['all', '全部'],
                ['unread', '未读'],
                ['failed', '失败'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => applyStatusFilter(key)}
                  aria-pressed={statusFilter === key}
                  className={`px-2.5 py-1.5 rounded-[6px] text-[12px] transition-colors cursor-pointer ${
                    statusFilter === key
                      ? 'bg-paper-deep text-ink-strong'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setCursorIdx(-1);
              }}
              placeholder="搜索标题或作者，如「红利」「老张」"
              aria-label="搜索标题或作者"
              className="w-full max-w-[300px] px-3 py-2 rounded-md border border-rule bg-paper-card text-[13px] text-ink placeholder:text-ink-muted focus:outline-none focus:border-accent"
            />
            <span className="text-[12px] text-ink-muted tnum whitespace-nowrap flex-1">
              {query || statusFilter !== 'all'
                ? `匹配 ${filtered.length} / ${totalCount}`
                : `共 ${totalCount} 条`}
            </span>
            <div
              className="flex items-center gap-0.5 rounded-md border border-rule bg-paper-card p-0.5"
              role="group"
              aria-label="排序方式"
            >
              {(
                [
                  ['latest', '最新'],
                  ['oldest', '最早'],
                  ['author', '作者'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => applySort(key)}
                  aria-pressed={sortKey === key}
                  className={`px-2 py-1.5 rounded-[6px] text-[12px] transition-colors cursor-pointer ${
                    sortKey === key
                      ? 'bg-paper-deep text-ink-strong'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              onClick={toggleBatchMode}
              aria-pressed={batchMode}
              className={`px-2.5 py-1.5 rounded-md border text-[12px] transition-colors cursor-pointer ${
                batchMode
                  ? 'border-accent-text text-accent-text bg-accent-text/5'
                  : 'border-rule text-ink-muted hover:border-ink-soft hover:text-ink'
              }`}
            >
              {batchMode ? '取消选择' : '批量选择'}
            </button>
            <button
              onClick={() => refetchVideos(true)}
              disabled={refreshing}
              title="刷新列表"
              aria-label="刷新列表"
              className="w-8 h-8 flex items-center justify-center rounded-md border border-rule text-ink-muted hover:border-ink-soft hover:text-ink transition-all cursor-pointer disabled:opacity-50"
            >
              <svg
                className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                />
              </svg>
            </button>
          </div>
        )}

        {/* 批量操作条（选择模式下置顶） */}
        {batchMode && !loading && (
          <div
            role="region"
            aria-label="批量操作"
            className="mb-5 flex items-center justify-between gap-3 p-3 bg-ink-strong text-paper rounded-lg shadow-[0_12px_32px_rgba(31,30,27,0.3)] font-ui"
          >
            <span className="text-[13px] tnum">已选 {selectedIds.size} 条</span>
            <div className="flex items-center gap-2">
              <button
                onClick={() =>
                  setSelectedIds(
                    selectedIds.size === filtered.length
                      ? new Set()
                      : new Set(filtered.map((v) => v.aweme_id)),
                  )
                }
                disabled={filtered.length === 0}
                className="px-3 py-1.5 rounded-md border border-paper/40 text-paper text-[13px] hover:border-paper transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {selectedIds.size === filtered.length ? '清空' : '全选'}
              </button>
              <button
                onClick={() => setBatchDeleteOpen(true)}
                disabled={selectedIds.size === 0 || batchDeleting}
                className="px-3 py-1.5 rounded-md bg-danger text-paper text-[13px] hover:opacity-90 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                删除所选记录
              </button>
              <button
                onClick={toggleBatchMode}
                className="px-3 py-1.5 rounded-md border border-paper/40 text-paper text-[13px] hover:border-paper transition-all cursor-pointer"
              >
                取消
              </button>
            </div>
          </div>
        )}

        {/* 视频列表 */}
        {!loading && filtered.length > 0 && (
          <>
          <h2 className="sr-only">视频列表</h2>
          <div className="grid grid-cols-1 gap-4 mb-8">
            {filtered.map((video, idx) => (
              <div
                key={video.aweme_id}
                ref={(el) => {
                  if (el) cardRefs.current.set(video.aweme_id, el);
                  else cardRefs.current.delete(video.aweme_id);
                }}
                className={
                  cursorIdx === idx
                    ? 'rounded-[10px] shadow-[0_0_0_2px_var(--color-accent-text)]'
                    : undefined
                }
              >
                <VideoCard
                  video={video}
                  onClick={batchMode ? undefined : () => handleOpenVideo(video)}
                  onDeleteRecord={handleDeleteRecord}
                  onDeleteWithFile={handleDeleteWithFile}
                  batchMode={batchMode}
                  selected={selectedIds.has(video.aweme_id)}
                  onSelect={toggleSelect}
                />
              </div>
            ))}
          </div>
          </>
        )}

        {/* 搜索/筛选无结果 */}
        {!loading && videos.length > 0 && filtered.length === 0 && (
          <div className="text-center py-16 font-ui">
            <p className="text-ink-muted text-[15px]">
              {query
                ? `没有匹配「${query}」的视频`
                : statusFilter === 'failed'
                  ? '没有识别失败的视频'
                  : '没有未读的视频'}
            </p>
            <button
              onClick={() => {
                setQuery('');
                applyStatusFilter('all');
              }}
              className="mt-3 text-[13px] text-accent-text hover:underline cursor-pointer"
            >
              {query ? '清空搜索' : '查看全部'}
            </button>
          </div>
        )}

        {/* 空状态 */}
        {!loading && videos.length === 0 && !error && (
          <div className="text-center py-16 font-ui">
            <p className="text-ink-muted text-[15px]">
              还没有采集到视频
            </p>
            <p className="text-ink-muted text-[13px] mt-2 opacity-90">
              采集任务完成后，文字稿会自动出现在这里
            </p>
            <button
              onClick={() => refetchVideos(true)}
              className="mt-4 px-3.5 py-1.5 rounded-md border border-rule text-ink-muted text-[13px] hover:border-ink-soft hover:text-ink transition-all cursor-pointer"
            >
              刷新
            </button>
          </div>
        )}
      </div>

      {/* 视频详情弹框 */}
      {selectedVideo && (
        <VideoModal
          video={selectedVideo}
          onClose={handleCloseModal}
          onDeleteRecord={handleModalDeleteRecord}
          onDeleteWithFile={handleModalDeleteWithFile}
          onRetried={handleActionComplete}
          onToast={(kind, message) => showToast({ kind, message }, 4000)}
        />
      )}

      {/* 定时任务管理弹框 */}
      {schedulerOpen && <SchedulerModal onClose={() => setSchedulerOpen(false)} />}

      {/* 删除二次确认（列表 / 弹框共用） */}
      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={runDelete}
        busy={actionLoading}
        danger
        title={
          deleteTarget?.kind === 'withFile'
            ? '删除记录与原始文件？'
            : '删除这条记录？'
        }
        message={
          deleteTarget?.kind === 'withFile' ? (
            <>
              将同时删除 <span className="text-ink-strong">{deleteTarget?.title}</span> 的记录
              和已转写的原始音频文件。此操作无法撤销。
            </>
          ) : (
            <>
              仅删除 <span className="text-ink-strong">{deleteTarget?.title}</span> 的记录，
              原始音频文件会保留。
            </>
          )
        }
        confirmLabel={deleteTarget?.kind === 'withFile' ? '删除（不可撤销）' : '删除'}
      />

      {/* 批量删除确认（仅删记录、保留原始文件，可整体撤销） */}
      <ConfirmDialog
        open={batchDeleteOpen}
        onClose={() => setBatchDeleteOpen(false)}
        onConfirm={runBatchDelete}
        busy={batchDeleting}
        danger
        title={`删除 ${selectedVideos.length} 条记录？`}
        message={
          <>
            将删除所选 <span className="text-ink-strong">{selectedVideos.length}</span>{' '}
            条视频的识别记录，原始音频文件会保留，删除后可在提示里整体撤销。
          </>
        }
        confirmLabel="删除所选记录"
      />

      {/* 操作反馈 */}
      <Toast toast={toast} />
    </main>
  );
}
