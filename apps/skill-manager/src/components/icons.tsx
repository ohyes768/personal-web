/**
 * 管理台手绘线性图标集（24 viewBox，stroke 1.8，随 currentColor 着色）。
 *
 * Hermes = 双翼 + 闪电（神使速度），
 * 其余为操作语义：加入队列 / Clone / 下架（断链）/ 删除。
 */

const STROKE_PROPS = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};


export function HermesIcon() {
  return (
    <svg {...STROKE_PROPS}>
      {/* 双翼 */}
      <path d="M11.3 13.6c0-4.7-2.6-8.4-7.5-9.8 1.6 4.6 4.4 7.7 7.5 8.8" />
      <path d="M12.7 13.6c0-4.7 2.6-8.4 7.5-9.8-1.6 4.6-4.4 7.7-7.5 8.8" />
      {/* 闪电 */}
      <path d="M13 9.5 9.8 14.6h2.5L11.2 20l4.3-5.8h-2.5l1.5-4.7z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function PlusIcon() {
  return (
    <svg {...STROKE_PROPS}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function CollectionIcon() {
  return (
    <svg {...STROKE_PROPS}>
      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
      <path d="m3 12 9 5 9-5M3 16l9 5 9-5" />
    </svg>
  );
}

export function SkillDocumentIcon() {
  return (
    <svg {...STROKE_PROPS}>
      <path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10l-7-7Z" />
      <path d="M13 3v7h7M8 14h8M8 17h5" />
    </svg>
  );
}

export function PencilIcon() {
  return (
    <svg {...STROKE_PROPS}>
      <path d="m14.5 5.5 4 4L8 20l-4.6.6L4 16z" />
      <path d="m12.5 7.5 4 4" />
    </svg>
  );
}

export function DownloadIcon() {
  return (
    <svg {...STROKE_PROPS}>
      <path d="M12 3v11" />
      <path d="m7.5 9.5 4.5 4.5 4.5-4.5" />
      <path d="M4.5 20h15" />
    </svg>
  );
}

export function UnlinkIcon() {
  return (
    <svg {...STROKE_PROPS}>
      <path d="M9 15 15 9" />
      <path d="M12.5 6.5 14 5a3.9 3.9 0 0 1 5.5 5.5L18 12" />
      <path d="M11.5 17.5 10 19a3.9 3.9 0 0 1-5.5-5.5L6 12" />
    </svg>
  );
}

export function TrashIcon() {
  return (
    <svg {...STROKE_PROPS}>
      <path d="M4 7h16" />
      <path d="M9.5 7V5.2c0-.7.5-1.2 1.2-1.2h2.6c.7 0 1.2.5 1.2 1.2V7" />
      <path d="m6 7 .9 12.2c.1 1 .9 1.8 1.9 1.8h6.4c1 0 1.8-.8 1.9-1.8L18 7" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

/** 14px 状态徽标用的小图标（✓ / ⚠ 字符的替代，同一笔触）。 */
const BADGE_STROKE_PROPS = {
  ...STROKE_PROPS,
  width: 14,
  height: 14,
  strokeWidth: 2.2,
};

export function CheckIcon() {
  return (
    <svg {...BADGE_STROKE_PROPS}>
      <path d="m4 12.5 5 5L20 6.5" />
    </svg>
  );
}

export function AlertTriangleIcon() {
  return (
    <svg {...BADGE_STROKE_PROPS}>
      <path d="M12 3.5 2.5 19.5h19L12 3.5Z" />
      <path d="M12 9.5v4.5" />
      <path d="M12 16.8v.2" />
    </svg>
  );
}

export function SyncIcon() {
  return (
    <svg {...BADGE_STROKE_PROPS}>
      <path d="M20 11a8 8 0 0 0-14.5-3.5M4 13a8 8 0 0 0 14.5 3.5" />
      <path d="M20 4v4h-4M4 20v-4h4" />
    </svg>
  );
}

export function ChevronDownIcon() {
  return (
    <svg {...BADGE_STROKE_PROPS}>
      <path d="m6 9.5 6 6 6-6" />
    </svg>
  );
}
