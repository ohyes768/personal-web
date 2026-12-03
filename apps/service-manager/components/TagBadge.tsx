"use client";

/** 标签药丸：列表行内、筛选栏、编辑弹窗共用。

 * 传 onClick 时是按钮（aria-pressed 标选中态）：列表行内点一下按该标签筛选，
 * 筛选栏与弹窗里同样走 onClick。不传 onClick 时是只读展示。
 */

export function TagBadge({
  tag,
  active = false,
  onClick,
  title,
  className,
}: {
  tag: string;
  active?: boolean;
  onClick?: () => void;
  title?: string;
  /** 附加样式钩子（如行内药丸选中态用弱于筛选栏的 outline 样式） */
  className?: string;
}) {
  const cls = `tag-pill${active ? " active" : ""}${className ? ` ${className}` : ""}`;
  if (!onClick) {
    return (
      <span className={`${cls} static`} title={title}>
        {tag}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={cls}
      aria-pressed={active}
      onClick={onClick}
      title={title}
    >
      {tag}
    </button>
  );
}
