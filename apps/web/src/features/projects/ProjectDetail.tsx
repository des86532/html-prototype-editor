import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PrototypeVersion } from '@hpe/shared';
import { api as defaultApi, type Api } from '@/lib/api';
import { messageForError } from '@/lib/errorMessages';
import { ImportDialog } from '@/features/import/ImportDialog';
import { SecurityReportPanel } from '@/features/import/SecurityReportPanel';
import { CdnAllowlistPicker } from '@/features/import/CdnAllowlistPicker';
import { ShareDialog } from '@/features/share/ShareDialog';
import { ExportDialog } from '@/features/export/ExportDialog';
import { VersionDiffDialog } from '@/features/versions/VersionDiffDialog';

export interface ProjectDetailProps {
  projectId: string;
  onOpenVersion: (versionNumber: number) => void;
  api?: Api;
}

const STATUS_LABEL: Record<PrototypeVersion['status'], string> = {
  processing: '處理中',
  ready: '就緒',
  rejected: '已拒絕',
};

const STATUS_CHIP: Record<PrototypeVersion['status'], string> = {
  processing: 'chip-warn',
  ready: 'chip-ok',
  rejected: 'chip-danger',
};

const SOURCE_LABEL: Record<PrototypeVersion['source'], string> = {
  upload: '上傳',
  restore: '還原',
  ai_edit: 'AI 修改',
  manual_edit: '手動修改',
};

/** 比較的預設基準：parent，沒有 parent 時用編號較小的上一個版本。 */
function defaultBaseOf(v: PrototypeVersion, all: PrototypeVersion[]): PrototypeVersion | undefined {
  const parent = all.find((x) => x.id === v.parentVersionId);
  if (parent) return parent;
  return all.filter((x) => x.number < v.number).sort((a, b) => b.number - a.number)[0];
}

export function ProjectDetail({ projectId, onOpenVersion, api = defaultApi }: ProjectDetailProps) {
  const qc = useQueryClient();
  const [importOpen, setImportOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [exportVersionId, setExportVersionId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [compare, setCompare] = useState<{ baseId: string; targetId: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const detail = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.getProject(projectId),
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ['project', projectId] });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteVersion(id),
    onSuccess: () => {
      setConfirmDelete(null);
      setError(null);
      void refresh();
    },
    onError: (e) => setError(messageForError(e)),
  });

  const rotate = useMutation({
    mutationFn: (id: string) => api.rotateContentKey(id),
    onSuccess: (_r, id) => {
      setConfirmRotate(null);
      setError(null);
      void refresh();
      void qc.invalidateQueries({ queryKey: ['version', id] });
    },
    onError: (e) => setError(messageForError(e)),
  });

  const restore = useMutation({
    mutationFn: (id: string) => api.restoreVersion(id),
    onSuccess: () => {
      setConfirmRestore(null);
      setError(null);
      void refresh();
    },
    onError: (e) => setError(messageForError(e)),
  });

  if (detail.isPending) return <p className="text-sm text-ink-3">載入中…</p>;
  if (detail.isError) {
    return (
      <p role="alert" className="text-sm text-danger">
        {messageForError(detail.error)}
      </p>
    );
  }

  const { project, versions: list } = detail.data;
  // 時間軸：新的在上
  const versions = [...list].sort((a, b) => b.number - a.number);
  const exportVersion = versions.find((v) => v.id === exportVersionId);

  return (
    <section className="space-y-6">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="min-w-0 flex-1 truncate text-2xl font-semibold tracking-tight text-ink">
          {project.name}
        </h1>
        <button type="button" onClick={() => setImportOpen(true)} className="btn btn-primary">
          匯入新版本
        </button>
        <button type="button" onClick={() => setShareOpen(true)} className="btn btn-secondary">
          分享
        </button>
      </header>

      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}

      {versions.length === 0 ? (
        <p className="text-sm text-ink-3">尚無版本，請先匯入原型。</p>
      ) : (
        <ul className="space-y-3">
          {versions.map((v) => (
            <li key={v.id} className="card space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <span className="font-mono text-lg font-medium text-ink">v{v.number}</span>
                {v.id === project.headVersionId && (
                  <span className="chip chip-accent">目前版本</span>
                )}
                <span className={`chip ${STATUS_CHIP[v.status]}`}>{STATUS_LABEL[v.status]}</span>
                <span className="chip chip-muted">{SOURCE_LABEL[v.source]}</span>
                <span className="text-sm text-ink-3">
                  {new Date(v.createdAt).toLocaleString('zh-TW')}
                </span>
                <span className="font-mono text-sm text-ink-3">{v.pages.length} 頁</span>
                <span className="ml-auto flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    aria-label={`開啟 v${v.number}`}
                    onClick={() => onOpenVersion(v.number)}
                    className="btn btn-primary btn-sm"
                  >
                    開啟
                  </button>
                  {defaultBaseOf(v, versions) && (
                    <button
                      type="button"
                      aria-label={`比較 v${v.number}`}
                      onClick={() =>
                        setCompare({ baseId: defaultBaseOf(v, versions)!.id, targetId: v.id })
                      }
                      className="btn btn-secondary btn-sm"
                    >
                      比較
                    </button>
                  )}
                  {v.id !== project.headVersionId &&
                    v.status === 'ready' &&
                    v.kind === 'published' &&
                    (confirmRestore === v.id ? (
                      <span className="flex items-center gap-1 text-xs text-ink-2">
                        <span>以 v{v.number} 的內容建立新版本並設為目前版本？</span>
                        <button
                          type="button"
                          disabled={restore.isPending}
                          onClick={() => restore.mutate(v.id)}
                          className="btn btn-primary btn-sm"
                        >
                          確認還原
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRestore(null)}
                          className="btn btn-ghost btn-sm"
                        >
                          取消
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        aria-label={`還原成 v${v.number}`}
                        onClick={() => setConfirmRestore(v.id)}
                        className="btn btn-secondary btn-sm"
                      >
                        還原成此版本
                      </button>
                    ))}
                  <button
                    type="button"
                    aria-expanded={expanded === v.id}
                    aria-label={`安全性與 CDN 設定 v${v.number}`}
                    onClick={() => setExpanded(expanded === v.id ? null : v.id)}
                    className="btn btn-secondary btn-sm"
                  >
                    安全性與 CDN
                  </button>
                  <button
                    type="button"
                    aria-label={`匯出 v${v.number}`}
                    onClick={() => setExportVersionId(v.id)}
                    className="btn btn-secondary btn-sm"
                  >
                    匯出
                  </button>
                  {confirmRotate === v.id ? (
                    <span className="flex items-center gap-1 text-xs text-ink-2">
                      <span>舊的內容網址將失效，確定？</span>
                      <button
                        type="button"
                        disabled={rotate.isPending}
                        onClick={() => rotate.mutate(v.id)}
                        className="btn btn-warn-solid btn-sm"
                      >
                        確認輪替
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRotate(null)}
                        className="btn btn-ghost btn-sm"
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      aria-label={`輪替內容金鑰 v${v.number}`}
                      onClick={() => setConfirmRotate(v.id)}
                      className="btn btn-secondary btn-sm"
                    >
                      輪替內容金鑰
                    </button>
                  )}
                  {confirmDelete === v.id ? (
                    <span className="flex items-center gap-1 text-xs text-ink-2">
                      <span>確定刪除 v{v.number}？</span>
                      <button
                        type="button"
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(v.id)}
                        className="btn btn-danger-solid btn-sm"
                      >
                        確認刪除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(null)}
                        className="btn btn-ghost btn-sm"
                      >
                        取消
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      aria-label={`刪除 v${v.number}`}
                      onClick={() => setConfirmDelete(v.id)}
                      className="btn btn-danger btn-sm"
                    >
                      刪除
                    </button>
                  )}
                </span>
              </div>
              {v.message && <p className="text-sm break-words text-ink-2">{v.message}</p>}
              {expanded === v.id && (
                <div className="space-y-3 rounded-md border border-line bg-paper p-3">
                  <SecurityReportPanel report={v.analysis} />
                  <CdnAllowlistPicker versionId={v.id} value={v.cdnAllowlist} api={api} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      <ImportDialog
        projectId={projectId}
        open={importOpen}
        api={api}
        onClose={() => setImportOpen(false)}
        onImported={() => {
          setImportOpen(false);
          void refresh();
        }}
      />
      <ShareDialog
        projectId={projectId}
        open={shareOpen}
        api={api}
        onClose={() => setShareOpen(false)}
      />
      {compare && (
        <VersionDiffDialog
          versions={versions}
          baseId={compare.baseId}
          targetId={compare.targetId}
          api={api}
          onClose={() => setCompare(null)}
        />
      )}
      {exportVersion && (
        <ExportDialog
          versionId={exportVersion.id}
          projectName={project.name}
          open
          api={api}
          onClose={() => setExportVersionId(null)}
        />
      )}
    </section>
  );
}
