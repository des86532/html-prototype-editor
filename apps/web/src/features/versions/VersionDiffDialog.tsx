import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { DiffHunk, PrototypeVersion, VersionFileChange } from '@hpe/shared';
import { api as defaultApi, type Api } from '@/lib/api';
import { messageForError } from '@/lib/errorMessages';
import { Modal } from '@/features/ui/Modal';

export interface VersionDiffDialogProps {
  /** 可選的版本（同一專案） */
  versions: PrototypeVersion[];
  baseId: string;
  targetId: string;
  onClose: () => void;
  api?: Api;
}

const CHANGE_LABEL: Record<VersionFileChange['change'], string> = {
  added: '新增',
  removed: '刪除',
  modified: '修改',
};

const CHANGE_CHIP: Record<VersionFileChange['change'], string> = {
  added: 'chip-ok',
  removed: 'chip-danger',
  modified: 'chip-warn',
};

const LINE_CLASS: Record<' ' | '+' | '-', string> = {
  ' ': 'text-ink-2',
  '+': 'bg-ok-soft text-ink',
  '-': 'bg-danger-soft text-ink',
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function Hunk({ hunk }: { hunk: DiffHunk }) {
  return (
    <div>
      <div className="bg-paper px-3 py-1 text-ink-3">
        @@ -{hunk.baseStart},{hunk.baseLines} +{hunk.targetStart},{hunk.targetLines} @@
      </div>
      {hunk.lines.map((l, i) => (
        <div key={i} className={`whitespace-pre-wrap break-all px-3 ${LINE_CLASS[l.op]}`}>
          <span aria-hidden="true" className="mr-2 select-none text-ink-3">
            {l.op}
          </span>
          {/* 程式碼一律以文字節點呈現，不解析成 HTML */}
          <span className="sr-only">{l.op === '+' ? '新增：' : l.op === '-' ? '刪除：' : ''}</span>
          {l.text}
        </div>
      ))}
    </div>
  );
}

function FileDiff({
  baseId,
  targetId,
  change,
  api,
}: {
  baseId: string;
  targetId: string;
  change: VersionFileChange;
  api: Api;
}) {
  const diff = useQuery({
    queryKey: ['versionFileDiff', targetId, baseId, change.path],
    queryFn: () => api.versionFileDiff(targetId, baseId, change.path),
    enabled: change.textDiffable,
  });
  if (!change.textDiffable) {
    return <p className="px-3 py-2 text-sm text-ink-3">不是文字檔或檔案太大，無法逐行比較。</p>;
  }
  if (diff.isPending) return <p className="px-3 py-2 text-sm text-ink-3">載入差異中…</p>;
  if (diff.isError) {
    return (
      <p role="alert" className="px-3 py-2 text-sm text-danger">
        {messageForError(diff.error)}
      </p>
    );
  }
  if (diff.data.tooComplex) {
    return <p className="px-3 py-2 text-sm text-ink-3">差異太大，無法在時限內計算逐行比較。</p>;
  }
  return (
    <div
      className="max-h-[50vh] overflow-auto font-mono text-xs"
      aria-label={`${change.path} 的逐行差異`}
    >
      {diff.data.hunks.map((h, i) => (
        <Hunk key={i} hunk={h} />
      ))}
    </div>
  );
}

function DiffBody({
  versions,
  baseId: initialBase,
  targetId: initialTarget,
  api = defaultApi,
}: Omit<VersionDiffDialogProps, 'onClose'>) {
  const [baseId, setBaseId] = useState(initialBase);
  const [targetId, setTargetId] = useState(initialTarget);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const baseSelect = useId();
  const targetSelect = useId();

  const diff = useQuery({
    queryKey: ['versionDiff', targetId, baseId],
    queryFn: () => api.versionDiff(targetId, baseId),
  });

  const choices = [...versions].sort((a, b) => b.number - a.number);
  const label = (v: PrototypeVersion) => `v${v.number}${v.message ? `：${v.message}` : ''}`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <label htmlFor={baseSelect} className="field-label">
            比較基準
          </label>
          <select
            id={baseSelect}
            value={baseId}
            onChange={(e) => {
              setBaseId(e.target.value);
              setOpenPath(null);
            }}
            className="input"
          >
            {choices.map((v) => (
              <option key={v.id} value={v.id}>
                {label(v)}
              </option>
            ))}
          </select>
        </div>
        <span aria-hidden="true" className="pb-2 text-ink-3">
          →
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <label htmlFor={targetSelect} className="field-label">
            比較目標
          </label>
          <select
            id={targetSelect}
            value={targetId}
            onChange={(e) => {
              setTargetId(e.target.value);
              setOpenPath(null);
            }}
            className="input"
          >
            {choices.map((v) => (
              <option key={v.id} value={v.id}>
                {label(v)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {diff.isPending ? (
        <p className="text-sm text-ink-3">比較中…</p>
      ) : diff.isError ? (
        <p role="alert" className="text-sm text-danger">
          {messageForError(diff.error)}
        </p>
      ) : diff.data.identical ? (
        <p role="status" className="text-sm text-ink-2">
          兩個版本的檔案完全相同。
        </p>
      ) : (
        <>
          <p role="status" className="text-sm text-ink-2">
            {diff.data.changes.length} 個檔案有變更，{diff.data.unchangedCount} 個未變更。
          </p>
          <ul className="divide-y divide-line rounded-md border border-line">
            {diff.data.changes.map((c) => {
              const expanded = openPath === c.path;
              const size = c.target?.size ?? c.base?.size ?? 0;
              return (
                <li key={c.path}>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setOpenPath(expanded ? null : c.path)}
                    className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-paper"
                  >
                    <span className={`chip ${CHANGE_CHIP[c.change]}`}>
                      {CHANGE_LABEL[c.change]}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-sm text-ink">
                      {c.path}
                    </span>
                    <span className="font-mono text-xs text-ink-3">{formatBytes(size)}</span>
                  </button>
                  {expanded && (
                    <div className="border-t border-line">
                      <FileDiff baseId={baseId} targetId={targetId} change={c} api={api} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

/** 比較兩個版本：檔案清單差異，點開文字檔看逐行差異。 */
export function VersionDiffDialog({ onClose, ...rest }: VersionDiffDialogProps) {
  return (
    <Modal open title="比較版本" onClose={onClose} widthClass="max-w-4xl">
      <DiffBody {...rest} />
    </Modal>
  );
}
