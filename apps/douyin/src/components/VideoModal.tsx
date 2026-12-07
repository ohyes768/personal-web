/**
 * VideoModal 组件
 * Douyin 模块的视频详情弹框组件
 *
 * 外壳走共享 Modal（Esc / 焦点圈闭 / role=dialog / 滚动锁）。
 * 破坏性删除走 ConfirmDialog 二次确认（原直接删除不可撤销）。
 * 文字稿支持一键复制全文 + 段落 hover 复制。
 */
import { useState, useEffect } from 'react';
import { VideoInfo, TranscriptSegment } from '@/lib/types';
import { mergeSegmentsToParagraphs } from '@/lib/segment';
import { useDouyinUtils } from '@/lib/hooks';
import { Loading } from './shared-ui/Loading';
import { useVideoDetail } from '@/lib/hooks';
import { douyinApi } from '@/lib/api';
import { Modal } from './shared-ui/Modal';

export interface VideoModalProps {
  video: VideoInfo;
  onClose: () => void;
  onDeleteRecord?: (videoId: string) => void;
  onDeleteWithFile?: (videoId: string) => void;
  /** 「重新识别」成功后回调（页面刷新列表/待处理计数） */
  onRetried?: () => void;
  /** 出错时向页面 toast 反馈（如重新识别失败） */
  onToast?: (kind: 'success' | 'error', message: string) => void;
}

export function VideoModal({
  video,
  onClose,
  onDeleteRecord,
  onDeleteWithFile,
  onRetried,
  onToast,
}: VideoModalProps) {
  const { formatTime, formatSegmentTime } = useDouyinUtils();
  const { loading: detailLoading, error: detailError, fetchDetail } = useVideoDetail();

  const [detailVideo, setDetailVideo] = useState<VideoInfo | null>(video);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  // 如果没有详细信息，获取详情（兼容 v2.0 status=unread/read 与 旧 completed）
  useEffect(() => {
    const hasTranscript = !!video.transcript;
    const isViewable = video.status === 'unread' || video.status === 'read' || video.status === 'completed';
    if (!hasTranscript && isViewable && !detailError) {
      fetchDetail(video.aweme_id).then((detail) => {
        if (detail) setDetailVideo(detail);
      });
    }
  }, [video, detailError, fetchDetail]);

  // status=processing 时自动轮询详情，转写完自动呈现（原静态文案永不更新）
  useEffect(() => {
    if (detailVideo?.status !== 'processing') return;
    const t = setInterval(() => {
      fetchDetail(detailVideo.aweme_id).then((detail) => {
        if (detail) setDetailVideo(detail);
      });
    }, 8000);
    return () => clearInterval(t);
  }, [detailVideo, fetchDetail]);

  const displayVideo = detailVideo?.transcript ? detailVideo : video;

  const fullText = displayVideo.transcript?.text ?? '';

  const flashCopied = (key: string) => {
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1500);
  };

  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flashCopied(key);
    } catch (err) {
      console.error('复制失败:', err);
    }
  };

  // 「重新识别」：把该视频重新标记为 pending，下次定时/手动处理会重跑 ASR
  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await douyinApi.markPending(displayVideo.aweme_id, {
        title: displayVideo.title,
        author: displayVideo.author,
        description: displayVideo.description,
      });
      onToast?.('success', '已放回识别队列，下次处理时自动重跑');
      onRetried?.();
      onClose();
    } catch (err) {
      console.error('重新识别失败:', err);
      onToast?.('error', '重新识别失败：无法放回队列，请稍后重试');
      setRetrying(false);
    }
  };

  const segments: TranscriptSegment[] = displayVideo.transcript?.segments ?? [];
  const paragraphs = mergeSegmentsToParagraphs(segments);

  const confirmCopy = (e: React.MouseEvent) => e.stopPropagation();

  // 操作栏：删除统一走页面级 ConfirmDialog（列表同款，避免双重确认）
  // failed 态与正常态共用，保证失败视频也能就地删除
  const actionBar = (
    <div className="mt-10 pt-6 border-t border-rule flex flex-wrap gap-2 justify-between items-center font-ui">
      <div className="flex gap-2 flex-wrap">
        <button
          onClick={() => onDeleteRecord?.(displayVideo.aweme_id)}
          className="px-4 py-2 rounded-md border border-rule text-ink bg-paper text-[13px] cursor-pointer transition-all inline-flex items-center gap-1.5 hover:border-ink-soft hover:bg-paper-deep"
        >
          删除记录
        </button>
        <button
          onClick={() => onDeleteWithFile?.(displayVideo.aweme_id)}
          className="px-4 py-2 rounded-md border border-danger text-danger bg-paper text-[13px] cursor-pointer transition-all inline-flex items-center gap-1.5 hover:bg-danger hover:text-paper"
        >
          删除记录与原始文件
        </button>
      </div>
      <button
        onClick={onClose}
        className="px-4 py-2 rounded-md border border-rule text-ink-muted bg-paper text-[13px] cursor-pointer transition-all hover:border-ink-soft hover:text-ink"
      >
        关闭
      </button>
    </div>
  );

  return (
    <Modal onClose={onClose} label={displayVideo.title || '视频详情'} maxWidthClassName="max-w-[920px]">
      {/* 头部：标题 + 关闭按钮（固定不滚） */}
      <header className="shrink-0 relative px-8 sm:px-14 pt-10 sm:pt-12 pb-6 border-b border-rule">
        <button
          onClick={onClose}
          className="absolute top-4 right-4 w-10 h-10 border-none bg-paper hover:bg-paper-deep rounded-full text-ink-muted hover:text-ink cursor-pointer text-base flex items-center justify-center transition-all focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-text"
          aria-label="关闭"
          data-autofocus
        >
          ✕
        </button>
        <h2 className="font-serif-cn text-[26px] sm:text-[30px] font-bold leading-tight text-ink-strong tracking-tight pr-12 line-clamp-2">
          {displayVideo.title || '未知标题'}
        </h2>
      </header>

      {/* 主体：滚动区 */}
      <div className="flex-1 overflow-y-auto px-8 sm:px-14 py-8 sm:py-10">
        <div className="font-ui text-[13px] text-ink-muted pb-6 mb-8 border-b border-rule flex flex-wrap gap-3.5 items-center">
          <span>作者 <span className="text-ink-strong font-medium">{displayVideo.author || '未知'}</span></span>
          <span className="text-ink-soft">·</span>
          <span>采集 <span className="text-ink-strong font-medium">{formatTime(displayVideo.upload_time)}</span></span>
          {displayVideo.video_publish_time && (
            <>
              <span className="text-ink-soft">·</span>
              <span>发布 <span className="text-ink-strong font-medium">{formatTime(displayVideo.video_publish_time)}</span></span>
            </>
          )}
          {displayVideo.transcript && (
            <>
              <span className="text-ink-soft">·</span>
              <span>音频 <span className="text-ink-strong font-medium tnum">{displayVideo.transcript.audio_duration.toFixed(0)}秒</span></span>
              <span className="text-ink-soft">·</span>
              <span className="group/conf relative">
                <span
                  tabIndex={0}
                  className="cursor-help border-b border-dotted border-ink-soft rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-text"
                >
                  识别置信度 <span className="text-ink-strong font-medium tnum">{(displayVideo.transcript.confidence * 100).toFixed(1)}%</span>
                </span>
                <span role="tooltip" className="absolute left-0 bottom-full mb-1.5 w-56 p-2.5 bg-ink-strong text-paper text-[12px] leading-relaxed rounded-md shadow-lg opacity-0 invisible group-hover/conf:opacity-100 group-hover/conf:visible group-focus-within/conf:opacity-100 group-focus-within/conf:visible transition-all duration-200 z-10 pointer-events-none">
                  语音识别对这段文字稿整体的把握程度，越高越接近原话
                </span>
              </span>
            </>
          )}
        </div>

        {detailLoading ? (
          <Loading message="加载详情中..." />
        ) : detailError ? (
          <div className="p-6 bg-danger/10 border border-danger/30 rounded-lg">
            <p className="text-danger">加载详情失败，请点「重新加载」重试</p>
            <button
              onClick={() => fetchDetail(displayVideo.aweme_id)}
              className="font-ui mt-3 px-3 py-1.5 rounded-md border border-danger text-danger text-[13px] hover:bg-danger hover:text-paper transition-all cursor-pointer"
            >
              重新加载
            </button>
          </div>
        ) : displayVideo.status === 'failed' ? (
          <>
          <div className="p-6 bg-danger/10 border border-danger/30 rounded-lg">
            <p className="text-danger text-[15px] font-medium">识别失败</p>
            <p className="font-ui text-[13px] text-ink-muted mt-1.5 leading-relaxed">
              {displayVideo.error
                ? `原因：${displayVideo.error.length > 60 ? `${displayVideo.error.slice(0, 60)}…` : displayVideo.error}`
                : '原因未知，通常是识别服务超时或临时故障。'}
              点「重新识别」把它放回队列，下次处理时会自动重跑。
            </p>
            <button
              onClick={handleRetry}
              disabled={retrying}
              className="font-ui mt-4 px-3.5 py-1.5 rounded-md border border-accent text-accent-text text-[13px] hover:bg-accent hover:text-paper transition-all cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <svg
                className={`w-3.5 h-3.5 ${retrying ? 'animate-spin' : ''}`}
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
              {retrying ? '正在加入队列…' : '重新识别'}
            </button>
          </div>
          {actionBar}
          </>
        ) : displayVideo.status === 'pending' || displayVideo.status === 'processing' ? (
          <div className="p-6 bg-ink/5 border border-ink/15 rounded-lg">
            <p className="text-ink-muted">
              {displayVideo.status === 'processing'
                ? '视频正在识别中，页面会自动刷新，稍等片刻即可看到文字稿'
                : '视频尚未开始识别，采集完成后会自动进入队列'}
            </p>
          </div>
        ) : displayVideo.status === 'deleted' ? (
          <div className="p-6 bg-ink/5 border border-ink/10 rounded-lg">
            <p className="text-ink-muted">此视频已被删除</p>
          </div>
        ) : (
          <>
            {/* 视频描述 */}
            {displayVideo.description && displayVideo.description !== displayVideo.title && (
              <div className="bg-paper-deep border-l-[3px] border-l-accent px-5 py-4 mb-8 rounded-r-md text-[15px] text-ink-muted leading-relaxed">
                <div className="font-ui text-[11px] uppercase tracking-[0.15em] text-ink-muted mb-1.5 font-semibold">
                  视频描述
                </div>
                {displayVideo.description}
              </div>
            )}

            {/* 文字稿 */}
            {displayVideo.transcript ? (
              <>
                <div className="flex items-center justify-between mb-2">
                  <div className="font-ui text-[11px] uppercase tracking-[0.2em] text-ink-muted font-semibold">
                    识别文字稿
                  </div>
                  <button
                    onClick={() => copyText(fullText, 'full')}
                    className="font-ui text-[12px] text-accent-text hover:underline cursor-pointer inline-flex items-center gap-1"
                  >
                    {copiedKey === 'full' ? (
                      <>✓ 已复制全文</>
                    ) : (
                      <>
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                        </svg>
                        复制全文
                      </>
                    )}
                  </button>
                </div>
                <div className="h-px bg-rule mb-6" />

                {segments.length > 0 ? (
                  <div className="space-y-0">
                    {paragraphs.map((paragraph, pIdx) => (
                      <div
                        key={pIdx}
                        data-para-idx={pIdx}
                        className="group/para grid grid-cols-[68px_1fr] gap-3 py-[3px] scroll-mt-16 transition-colors hover:bg-accent/[0.03]"
                      >
                        <span className="tnum font-serif-en text-[11px] text-accent-text pt-[7px] whitespace-nowrap tracking-wide select-none">
                          {formatSegmentTime(paragraph.start_time)}
                        </span>
                        <span className="font-serif-cn text-[18px] leading-[1.85] text-ink tracking-wide flex items-start gap-2">
                          <span className="min-w-0">
                            {paragraph.segments.map((s) => s.text).join(' ')}
                          </span>
                          <button
                            onClick={(e) => {
                              confirmCopy(e);
                              copyText(
                                paragraph.segments.map((s) => s.text).join(' '),
                                `p${pIdx}`,
                              );
                            }}
                            className="shrink-0 opacity-0 group-hover/para:opacity-100 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-60 transition-opacity p-1 -m-1 [@media(pointer:coarse)]:p-2.5 text-ink-muted hover:text-accent-text cursor-pointer"
                            aria-label={`复制第 ${pIdx + 1} 段`}
                            title="复制此段"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                            </svg>
                          </button>
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="font-serif-cn text-[17px] leading-[1.85] text-ink whitespace-pre-wrap tracking-wide">
                    {displayVideo.transcript.text}
                  </p>
                )}
              </>
            ) : (
              <div className="bg-paper-deep px-6 py-6 rounded-lg">
                <p className="text-ink-muted">暂无文字稿</p>
              </div>
            )}

            {actionBar}
          </>
        )}
      </div>
    </Modal>
  );
}
