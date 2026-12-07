/**
 * Douyin 模块自定义 Hooks
 * 封装组件中可复用的状态逻辑
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { douyinApi } from './api';
import type {
  VideoInfo,
  VideoListResponse,
  StatsResponse,
  ProcessTaskResponse,
} from './types';
import type { ToastData } from '@/components/shared-ui/Toast';

/**
 * Toast 状态 Hook：自动在 duration 后收起
 */
export function useToast(duration = 3000) {
  const [toast, setToast] = useState<ToastData | null>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const showToast = useCallback(
    (data: ToastData, ms?: number) => {
      setToast(data);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setToast(null), ms ?? duration);
    },
    [duration],
  );

  const clearToast = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setToast(null);
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return { toast, showToast, clearToast };
}

/**
 * 视频列表 Hook
 * 后端默认过滤掉 pending/deleted，返回 read+unread+processing+failed 混合列表
 */
export function useDouyinVideos() {
  const [videos, setVideos] = useState<VideoInfo[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchVideos = useCallback(async (isRefresh: boolean = false) => {
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);

    try {
      const data = await douyinApi.getVideos();

      setVideos(data.videos || []);
      setTotalCount(data.total_count ?? data.videos?.length ?? 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取数据失败');
      console.error('Error fetching videos:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchVideos();
  }, [fetchVideos]);

  return {
    videos,
    totalCount,
    loading,
    refreshing,
    error,
    refetch: fetchVideos,
  };
}

/**
 * 待处理数量 Hook
 * error 为真时 pendingCount 不可信，UI 应显示「待处理 (?)」而非假 0
 */
export function usePendingCount() {
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState(false);

  const fetchPendingCount = useCallback(async () => {
    try {
      const data = await douyinApi.getStats();
      setPendingCount(data.pending || 0);
      setError(false);
    } catch (err) {
      setError(true);
      console.error('Error fetching pending count:', err);
    }
  }, []);

  useEffect(() => {
    fetchPendingCount();
  }, [fetchPendingCount]);

  return {
    pendingCount,
    pendingError: error,
    refetch: fetchPendingCount,
  };
}

/**
 * 异步处理 Hook
 *
 * 启动后保持"处理中"状态并轮询 stats（后端 fire-and-forget，前端看不到完成时刻）：
 * - 轮询把 pending/processing 归零或超时后，自动收尾（刷新列表 + 收起横幅）
 * - 不再用固定 3s/5s setTimeout 提前收起——那样后台 ASR 还在跑，界面却已死寂
 */
export function useAsyncProcess(onComplete?: () => void) {
  const [processing, setProcessing] = useState(false);
  const [processMessage, setProcessMessage] = useState<string>('');
  const pollRef = useRef<NodeJS.Timeout | null>(null);
  const startedAtRef = useRef<number>(0);
  // 后端 ASR 串行处理，单条可达数分钟；给一个宽超时兜底
  const PROCESS_TIMEOUT_MS = 10 * 60 * 1000;

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const finish = useCallback(() => {
    stopPolling();
    setProcessing(false);
    setProcessMessage('');
    onComplete?.();
  }, [stopPolling, onComplete]);

  const startProcess = useCallback(async () => {
    setProcessing(true);
    startedAtRef.current = Date.now();
    setProcessMessage('正在启动语音识别处理…');

    let pending = 0;
    try {
      const res = await douyinApi.processAsync();
      pending = res?.data?.pending ?? 0;
      if (!res?.success) {
        // 已有任务在跑 / 后端拒绝：短暂展示原因再收尾
        setProcessMessage(res?.message || '已有处理任务在进行中');
        setTimeout(finish, 2500);
        return;
      } else if (pending === 0) {
        setProcessMessage('没有待处理的视频');
        setTimeout(finish, 2500);
        return;
      }
    } catch (err) {
      setProcessMessage('启动处理失败，请稍后重试');
      console.error('启动 ASR 处理失败:', err);
      setTimeout(finish, 2500);
      return;
    }

    // 启动成功：进入轮询，直到 pending 与 processing 都归零
    setProcessMessage(`正在识别 ${pending} 个视频，完成后自动刷新…`);
    stopPolling();
    pollRef.current = setInterval(async () => {
      try {
        const stats = await douyinApi.getStats();
        const active = (stats.pending || 0) + (stats.processing || 0);
        if (active === 0 || Date.now() - startedAtRef.current > PROCESS_TIMEOUT_MS) {
          setProcessMessage('处理完成，已刷新列表');
          // 短暂展示完成态再收起
          setTimeout(finish, 1200);
        } else {
          setProcessMessage(
            `正在识别 ${active} 个视频，完成后自动刷新…`,
          );
        }
      } catch {
        // 轮询失败不中断，下一轮再试
      }
    }, 5000);
  }, [onComplete, stopPolling, finish]);

  // 卸载清理
  useEffect(() => {
    return () => stopPolling();
  }, [stopPolling]);

  return {
    processing,
    processMessage,
    startProcess,
  };
}

/**
 * 视频操作 Hook
 */
export function useVideoActions(onSuccess?: () => void) {
  const [loading, setLoading] = useState(false);

  const deleteRecord = useCallback(async (videoId: string) => {
    setLoading(true);
    try {
      await douyinApi.deleteRecord(videoId);
      onSuccess?.();
    } catch (err) {
      console.error('删除记录失败:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [onSuccess]);

  const deleteWithFile = useCallback(async (videoId: string) => {
    setLoading(true);
    try {
      await douyinApi.deleteWithFile(videoId);
      onSuccess?.();
    } catch (err) {
      console.error('删除失败:', err);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [onSuccess]);

  return {
    loading,
    deleteRecord,
    deleteWithFile,
  };
}

/**
 * 视频详情 Hook
 */
export function useVideoDetail() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchDetail = useCallback(async (videoId: string): Promise<VideoInfo | null> => {
    setLoading(true);
    setError(null);

    try {
      const detail = await douyinApi.getVideoDetail(videoId);
      return detail;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : '获取详情失败';
      setError(errorMessage);
      console.error('获取视频详情失败:', err);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  return {
    loading,
    error,
    fetchDetail,
  };
}

/**
 * 工具函数 Hook
 */
export function useDouyinUtils() {
  const formatTime = useCallback((timestamp: number | string | undefined): string => {
    if (!timestamp) return '未知';
    if (typeof timestamp === 'number') {
      return new Date(timestamp * 1000).toLocaleString('zh-CN');
    }
    return new Date(timestamp).toLocaleString('zh-CN');
  }, []);

  // ≥1h 用 h:mm:ss，避免长音频渲染成 "65:00" 这种误读
  const formatSegmentTime = useCallback((seconds: number): string => {
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const mm = mins.toString().padStart(2, '0');
    const ss = secs.toString().padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }, []);

  return {
    formatTime,
    formatSegmentTime,
  };
}