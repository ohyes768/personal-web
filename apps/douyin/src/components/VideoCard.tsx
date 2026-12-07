/**
 * VideoCard 组件
 * Douyin 模块的视频卡片组件
 */
import { VideoInfo } from '@/lib/types';

export interface VideoCardProps {
  video: VideoInfo;
  onClick?: () => void;
  onDeleteRecord?: (videoId: string) => void;
  onDeleteWithFile?: (videoId: string) => void;
  /** 批量选择模式：点击卡片切换选中，隐藏单项删除 */
  batchMode?: boolean;
  selected?: boolean;
  onSelect?: (videoId: string) => void;
}

const BTN_BASE =
  'font-ui w-10 h-10 flex items-center justify-center rounded transition-all cursor-pointer ' +
  'opacity-40 group-hover:opacity-100 focus-visible:opacity-100 ' +
  '[@media(pointer:coarse)]:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-text';

export function VideoCard({
  video,
  onClick,
  onDeleteRecord,
  onDeleteWithFile,
  batchMode = false,
  selected = false,
  onSelect,
}: VideoCardProps) {
  const isUnread = video.status === 'unread';
  const isFailed = video.status === 'failed';

  return (
    <div
      onClick={batchMode ? () => onSelect?.(video.aweme_id) : onClick ?? undefined}
      className={`group relative p-6 sm:p-7 bg-paper-card border rounded-[10px] cursor-pointer transition-all duration-200 shadow-[0_1px_2px_rgba(43,42,40,0.04),0_2px_8px_rgba(43,42,40,0.04)] hover:-translate-y-px hover:shadow-[0_4px_12px_rgba(43,42,40,0.06),0_16px_32px_rgba(43,42,40,0.06)] ${
        selected ? 'border-accent-text' : 'border-rule hover:border-ink-soft'
      }`}
    >
      <div className="flex justify-between items-start mb-2.5 gap-4">
        <h3 className="flex-1 min-w-0 leading-snug flex items-start gap-2.5">
          {batchMode && (
            <span
              aria-hidden
              className={`mt-[0.45em] shrink-0 w-5 h-5 rounded border flex items-center justify-center ${
                selected
                  ? 'bg-accent-text border-accent-text text-paper'
                  : 'border-ink-soft bg-paper'
              }`}
            >
              {selected && (
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                </svg>
              )}
            </span>
          )}
          {batchMode ? (
            <span className="font-serif-cn text-[19px] sm:text-[20px] font-bold text-ink-strong tracking-tight min-w-0">
              {isUnread && (
                <span
                  className="mr-2 inline-block w-2 h-2 rounded-full bg-accent align-middle"
                  aria-label="未读"
                  title="未读"
                />
              )}
              {video.title || '未知标题'}
            </span>
          ) : (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onClick?.();
              }}
              aria-label={`打开「${video.title || '这条视频'}」的文字稿`}
              className="font-serif-cn text-[19px] sm:text-[20px] font-bold text-ink-strong tracking-tight flex items-start gap-2 text-left hover:underline underline-offset-4 decoration-rule focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-text focus-visible:rounded-sm cursor-pointer"
            >
              {isUnread && (
                <span
                  className="mt-[0.55em] shrink-0 w-2 h-2 rounded-full bg-accent"
                  aria-label="未读"
                  title="未读"
                />
              )}
              <span className="min-w-0">{video.title || '未知标题'}</span>
            </button>
          )}
        </h3>
        {!batchMode && (
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={(e) => {
                e.stopPropagation();
                onDeleteRecord?.(video.aweme_id);
              }}
              className={`${BTN_BASE} bg-ink/5 hover:bg-ink/15 text-ink-muted`}
              title="删除记录（保留原始文件）"
              aria-label={`删除「${video.title || '这条视频'}」的记录，保留原始文件`}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onDeleteWithFile?.(video.aweme_id);
              }}
              className={`${BTN_BASE} bg-danger/10 hover:bg-danger text-danger hover:text-paper`}
              title="删除记录与原始文件（不可撤销）"
              aria-label={`删除「${video.title || '这条视频'}」的记录与原始文件，不可撤销`}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </button>
          </div>
        )}
      </div>

      <p className="font-ui text-[13px] text-ink-muted mb-3.5 flex items-center gap-2.5 flex-wrap">
        <span>{video.author || '未知'}</span>
        <span className="text-ink-soft">·</span>
        <span>
          {video.upload_time
            ? `采集于 ${new Date(video.upload_time).toLocaleString('zh-CN')}`
            : '采集时间未知'}
        </span>
        {isFailed && (
          <span className="px-1.5 py-0.5 rounded border border-danger/30 bg-danger/10 text-danger text-[11px] font-medium">
            识别失败
          </span>
        )}
      </p>

      {/* 文字稿预览 */}
      <div>
        {video.transcript?.text ? (
          <p className="text-ink-muted text-[15px] leading-[1.7] line-clamp-2 m-0">
            {video.transcript.text.slice(0, 120)}
            {video.transcript.text.length > 120 ? '...' : ''}
          </p>
        ) : (
          <p className="text-ink-muted text-[14px] italic">
            {isFailed ? '识别失败，暂无文字稿' : '无解说'}
          </p>
        )}
      </div>
    </div>
  );
}
