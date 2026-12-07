'use client';

import { useRef, useState, type FormEvent } from 'react';
import { getTagCandidates } from '@/lib/tagCandidates';
import { dialogGhostButton, dialogPrimaryButton, errorBlockClass, ghostButton } from '@/lib/ui';
import { useDialogBehavior } from '@/lib/useDialogBehavior';
import type { SkillCard } from '@/lib/types';

const MAX_TAG_LENGTH = 40;

interface EditSkillTagsDialogProps {
  skill: SkillCard;
  allTags: string[];
  busy?: boolean;
  error?: string;
  onSave: (tags: string[]) => void;
  onClose: () => void;
}

/** 单卡标签编辑弹窗：勾选已有标签 + 输入新标签，直接保存。 */
export default function EditSkillTagsDialog({
  skill,
  allTags,
  busy = false,
  error,
  onSave,
  onClose,
}: EditSkillTagsDialogProps) {
  const [selected, setSelected] = useState<string[]>(skill.tags);
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  // 表单弹窗：焦点圈定 + 关闭归还焦点；Esc 不关（有未保存的标签草稿）
  useDialogBehavior(dialogRef, null);

  const candidates = getTagCandidates(allTags, skill.tags, selected);

  function toggle(tag: string) {
    setSelected((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
    );
  }

  function addDraft() {
    const tag = draft.trim();
    if (!tag) {
      return;
    }
    if (tag.length > MAX_TAG_LENGTH) {
      setDraftError(`标签最长 ${MAX_TAG_LENGTH} 个字符`);
      return;
    }
    if (selected.includes(tag)) {
      setDraftError('该标签已勾选');
      return;
    }
    setSelected((prev) => [...prev, tag]);
    setDraft('');
    setDraftError('');
  }

  function handleDraftKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault();
      addDraft();
    }
  }

  function handleSave(event: FormEvent) {
    event.preventDefault();
    if (busy) {
      return;
    }
    onSave([...selected].sort());
  }

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`编辑「${skill.name}」的标签`}
    >
      <form
        className="w-full max-w-md rounded-lg bg-white p-5 shadow-xl"
        onSubmit={handleSave}
      >
        <h2 className="text-lg font-semibold text-slate-800">
          编辑标签 · {skill.name}
        </h2>

        {candidates.length > 0 ? (
          <div className="mt-3 flex max-h-56 flex-wrap gap-1.5 overflow-y-auto">
            {candidates.map((tag) => {
              const active = selected.includes(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  onClick={() => toggle(tag)}
                  className={`rounded-full px-2.5 py-0.5 text-xs ${
                    active
                      ? 'bg-sky-700 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {tag}
                </button>
              );
            })}
          </div>
        ) : (
          <p className="mt-3 text-sm text-slate-500">暂无任何标签，输入新标签创建</p>
        )}

        <div className="mt-3 flex gap-2">
          <input
            type="text"
            value={draft}
            maxLength={MAX_TAG_LENGTH}
            onChange={(event) => {
              setDraft(event.target.value);
              setDraftError('');
            }}
            onKeyDown={handleDraftKeyDown}
            placeholder="输入新标签，回车添加"
            className="flex-1 rounded border border-slate-300 px-3 py-1.5 text-sm focus:border-sky-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={addDraft}
            disabled={!draft.trim()}
            className={ghostButton}
          >
            添加
          </button>
        </div>
        {draftError ? (
          <p className="mt-1.5 text-xs text-rose-600" role="alert">
            {draftError}
          </p>
        ) : null}

        {error ? (
          <p className={`mt-3 ${errorBlockClass}`} role="alert">
            {error}
          </p>
        ) : null}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className={dialogGhostButton}
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy}
            className={dialogPrimaryButton}
          >
            保存
          </button>
        </div>
      </form>
    </div>
  );
}
