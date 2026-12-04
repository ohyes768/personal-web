'use client';
import { useState } from 'react';
import type { PostInfo } from '@/lib/types';
import { formatTime } from '@/lib/hooks';

interface Props {
  post: PostInfo;
  onSelect: (post: PostInfo) => void;
  onDelete?: (post: PostInfo) => void;
  deleting?: boolean;
  channelTitle?: string;
  onChannelSelect?: (channel: string) => void;
}

export default function PostCard({ post, onSelect, onDelete, deleting, channelTitle, onChannelSelect }: Props) {
  const [confirming, setConfirming] = useState(false);
  const open = () => { if (!confirming) onSelect(post); };
  const handleDelete = (e: React.MouseEvent) => {
    // 阻止冒泡，避免触发卡片的 onSelect 打开 Modal
    e.stopPropagation();
    if (!onDelete || deleting) return;
    // 第一次点击展开内联确认，第二次执行删除（与渠道管理一致的确认模式）
    if (confirming) onDelete(post);
    else setConfirming(true);
  };

  return (
    /* 卡片本身保持可点击但不带按钮语义（aria 不允许按钮嵌套交互元素）；键盘/读屏通过标题按钮打开文章 */
    <article
      onClick={open}
      className="group relative bg-paper-card border border-rule rounded-[10px] p-5 cursor-pointer transition-all duration-200 hover:-translate-y-px hover:border-ink-soft hover:shadow-[0_2px_4px_rgba(43,42,40,0.05),0_6px_16px_rgba(43,42,40,0.06)]"
    >
      {/* 删除按钮（右上角；桌面低透明、hover 提亮，触屏常显；删除中显示 loading） */}
      {onDelete && (
        <button
          onClick={handleDelete}
          disabled={deleting}
          aria-label={confirming ? '确认删除这篇文章' : '删除文章'}
          title={deleting ? '删除中…' : '删除文章'}
          className="absolute top-3 right-3 w-7 h-7 flex items-center justify-center rounded-[6px] text-ink-muted hover:text-danger hover:bg-danger/[0.08] opacity-40 group-hover:opacity-100 focus-visible:opacity-100 transition-all font-ui text-[18px] leading-none disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {deleting ? '…' : '×'}
        </button>
      )}

      {/* 标题（pr-8 给右上角删除按钮留位置） */}
      <h2 className="font-serif-cn text-[19px] font-semibold text-ink-strong leading-snug mb-2 line-clamp-2 pr-8">
        {/* 标题即"打开文章"控件：键盘/读屏可聚焦；卡片整体仍可点击（鼠标快捷路径） */}
        <button
          onClick={e => { e.stopPropagation(); open(); }}
          className="text-left cursor-pointer hover:underline underline-offset-2 decoration-accent/40"
        >
          {post.title}
        </button>
      </h2>

      {/* 元信息 */}
      <div className="flex flex-wrap items-center gap-3 font-ui text-[13px] text-ink-muted mb-3">
        <button onClick={e => { e.stopPropagation(); onChannelSelect?.(post.channel || 'unclassified'); }} className="px-2 py-0.5 rounded bg-accent/[0.08] text-accent-deep hover:bg-accent/20 font-medium">{channelTitle || post.channel || '未分类'}</button>
        {post.source && (
          <span className="inline-flex items-center px-2 py-0.5 rounded-[4px] bg-accent/[0.08] text-accent-deep font-medium">
            工具：{post.source}
          </span>
        )}
        <time className="tnum">{formatTime(post.created_at)}</time>
      </div>

      {/* 摘要 */}
      {post.preview && (
        <p className="text-[15px] text-ink-muted leading-relaxed line-clamp-2">
          {post.preview}
        </p>
      )}

      {/* 内联删除确认（替代原生 confirm，保留产品视觉语言） */}
      {confirming && onDelete && (
        <div className="mt-3 pt-3 border-t border-rule flex flex-wrap items-center gap-2 font-ui text-[13px]" onClick={e => e.stopPropagation()}>
          <span className="text-ink-muted">确定删除「{post.title || '这篇文章'}」？</span>
          <button onClick={() => onDelete(post)} disabled={deleting} className="px-2.5 py-1 rounded-md border border-danger/40 text-danger hover:bg-danger/[0.08] disabled:opacity-50 whitespace-nowrap">
            {deleting ? '删除中…' : '删除'}
          </button>
          <button onClick={() => setConfirming(false)} className="px-2.5 py-1 rounded-md bg-paper-deep hover:bg-rule text-ink-muted whitespace-nowrap">取消</button>
        </div>
      )}
    </article>
  );
}
