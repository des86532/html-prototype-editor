import { AppError, UPLOAD_LIMITS } from '@hpe/shared';
import { inArray, sql } from 'drizzle-orm';
import mime from 'mime-types';
import type { Db } from '../db/client.js';
import { assets, prototypeVersions } from '../db/schema.js';
import { newContentKey, newId, sha256Hex } from '../ids.js';
import type { StorageAdapter } from '../storage/types.js';
import {
  advanceHeadIfNewer,
  loadVersionRow,
  lockProject,
  manifestHashOf,
  nextVersionNumber,
} from '../versions/history.js';
import { analyzeBundle } from './analyze.js';
import { detectEntry } from './entryDetect.js';
import { extensionOf, finalizeEntries, isPagePath, type BundleFile } from './validateEntries.js';

/** 匯入時持 shared lock、清除孤立 blob 時持 exclusive lock，避免剛寫入的 blob 被誤刪。 */
export const BLOB_LOCK_KEY = 7_301_001;

const MIME_OVERRIDES: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  map: 'application/json',
  svg: 'image/svg+xml',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  avif: 'image/avif',
  txt: 'text/plain',
};

/** MIME 一律由副檔名決定，絕不採用上傳時宣稱的類型。 */
export function mimeForPath(p: string): string {
  const ext = extensionOf(p);
  return MIME_OVERRIDES[ext] ?? (mime.lookup(ext) || 'application/octet-stream');
}

/** 單一 HTML／貼上原始碼 → 只有一個檔案（index.html）的 bundle。 */
export function singleHtmlBundle(html: Buffer): BundleFile[] {
  if (html.length > UPLOAD_LIMITS.maxSingleHtmlBytes) {
    throw new AppError('IMPORT_ARCHIVE_TOO_LARGE', 'HTML 超過大小上限', {
      limit: UPLOAD_LIMITS.maxSingleHtmlBytes,
    });
  }
  return finalizeEntries([{ path: 'index.html', data: html }]);
}

export interface ImportDeps {
  db: Db;
  storage: StorageAdapter;
}

async function putAll(
  storage: StorageAdapter,
  blobs: Map<string, Buffer>,
  concurrency = 8,
): Promise<void> {
  const queue = [...blobs.entries()];
  const worker = async () => {
    for (let item = queue.pop(); item; item = queue.pop()) {
      await storage.put(item[0], item[1], item[1].length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
}

export interface ImportResult {
  versionId: string;
}

/**
 * 分析 bundle、把內容定址的 blob 寫入 storage，並建立版本（含 assets）。
 * 新版本接在目前 head 之後（parent = head），並沿用 head 的 CDN 白名單；
 * 沒有指定入口時，若 head 的入口頁仍存在就沿用。
 * 入口不明確（多個 HTML 且沒有 index.html）時版本狀態為 `processing`，附 entryCandidates，
 * 這時 head 不移動，等選定入口（PATCH /versions/:id）才成為 head。
 */
export async function importBundle(
  deps: ImportDeps,
  input: {
    projectId: string;
    files: BundleFile[];
    entryPage?: string | undefined;
    message?: string | undefined;
    createdById: string;
  },
): Promise<ImportResult> {
  const blobs = new Map<string, Buffer>();
  const rows = input.files.map((f) => {
    const sha256 = sha256Hex(f.data);
    blobs.set(sha256, f.data);
    return { path: f.path, sha256, size: f.data.length, mime: mimeForPath(f.path) };
  });

  // 先用檔案路徑檢查入口（沒有 HTML、指定的入口不存在），避免寫入 blob 後才失敗留下孤立檔案
  detectEntry(
    input.files.filter((f) => isPagePath(f.path)).map((f) => ({ path: f.path, title: null })),
    input.entryPage,
  );

  const versionId = newId();
  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(${BLOB_LOCK_KEY}::bigint)`);
    // blob 與 head 無關：先寫入，避免大檔上傳期間一直鎖著專案列
    await putAll(deps.storage, blobs);
    // 鎖住 project 列：同一專案同時匯入時版本編號與 head 不會互相覆蓋
    const project = await lockProject(tx, input.projectId);
    const head = await loadVersionRow(tx, project.headVersionId);
    const cdnAllowlist = head ? [...head.cdnAllowlist] : [];
    const { report, pages } = analyzeBundle(input.files, cdnAllowlist);
    const inheritedEntry =
      input.entryPage === undefined && head && pages.some((p) => p.path === head.entryPage)
        ? head.entryPage
        : undefined;
    const decision = detectEntry(pages, input.entryPage ?? inheritedEntry);
    const number = await nextVersionNumber(tx, input.projectId);
    await tx.insert(prototypeVersions).values({
      id: versionId,
      projectId: input.projectId,
      number,
      contentKey: newContentKey(),
      entryPage: decision.entryPage,
      pages,
      cdnAllowlist,
      analysis: report,
      status: decision.status,
      entryCandidates: decision.candidates,
      parentVersionId: head?.id ?? null,
      kind: 'published',
      source: 'upload',
      message: input.message || null,
      createdById: input.createdById,
      manifestHash: manifestHashOf(rows),
    });
    await tx.insert(assets).values(rows.map((r) => ({ ...r, versionId })));
    await advanceHeadIfNewer(tx, project, {
      id: versionId,
      number,
      kind: 'published',
      status: decision.status,
    });
  });
  return { versionId };
}

/** 刪除版本／專案後，清除不再被任何 asset 參照的 blob。 */
export async function gcBlobs(deps: ImportDeps, candidates: string[]): Promise<void> {
  const unique = [...new Set(candidates)];
  if (unique.length === 0) return;
  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${BLOB_LOCK_KEY}::bigint)`);
    const referenced = new Set<string>();
    for (let i = 0; i < unique.length; i += 1000) {
      const chunk = unique.slice(i, i + 1000);
      const found = await tx
        .selectDistinct({ sha: assets.sha256 })
        .from(assets)
        .where(inArray(assets.sha256, chunk));
      for (const r of found) referenced.add(r.sha);
    }
    for (const sha of unique) {
      if (!referenced.has(sha)) await deps.storage.delete(sha);
    }
  });
}
