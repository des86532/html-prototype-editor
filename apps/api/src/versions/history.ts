import {
  AppError,
  TEXT_DIFF_EXTENSIONS,
  VERSION_LIMITS,
  type AssetManifestEntry,
  type DiffHunk,
  type VersionDiffResponse,
  type VersionFileChange,
  type VersionFileDiffResponse,
} from '@hpe/shared';
import { structuredPatch } from 'diff';
import { and, desc, eq, isNull, max } from 'drizzle-orm';
import type { DbLike } from '../db/client.js';
import { assets, projects, prototypeVersions } from '../db/schema.js';
import type { ProjectRow, VersionRow } from '../dto.js';
import { sha256Hex } from '../ids.js';
import { extensionOf } from '../import/validateEntries.js';
import type { StorageAdapter } from '../storage/types.js';

/** 差異計算的時間上限：超過就回報 tooComplex，避免大檔拖住 API。 */
const DIFF_TIMEOUT_MS = 2000;

/**
 * 檔案清單的雜湊：依路徑以位元組順序排序，`path:sha256` 以換行串接後取 sha256。
 * 與 migration 0004 回填既有資料的 SQL（`ORDER BY path COLLATE "C"`）算法一致。
 */
export function manifestHashOf(entries: readonly { path: string; sha256: string }[]): string {
  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  );
  return sha256Hex(sorted.map((e) => `${e.path}:${e.sha256}`).join('\n'));
}

/** 鎖住專案列（同一專案的版本編號、head 變更彼此序列化）。 */
export async function lockProject(tx: DbLike, projectId: string): Promise<ProjectRow> {
  const [row] = await tx.select().from(projects).where(eq(projects.id, projectId)).for('update');
  if (!row) throw new AppError('NOT_FOUND');
  return row;
}

export async function nextVersionNumber(tx: DbLike, projectId: string): Promise<number> {
  const [agg] = await tx
    .select({ n: max(prototypeVersions.number) })
    .from(prototypeVersions)
    .where(eq(prototypeVersions.projectId, projectId));
  return (agg?.n ?? 0) + 1;
}

export async function loadVersionRow(tx: DbLike, id: string | null): Promise<VersionRow | null> {
  if (!id) return null;
  const [row] = await tx.select().from(prototypeVersions).where(eq(prototypeVersions.id, id));
  return row ?? null;
}

/** 版本變成可用的正式版本時：比目前 head 新（編號較大）才移動 head。呼叫前須已鎖住專案列。 */
export async function advanceHeadIfNewer(
  tx: DbLike,
  project: ProjectRow,
  version: Pick<VersionRow, 'id' | 'number' | 'kind' | 'status'>,
): Promise<void> {
  if (version.kind !== 'published' || version.status !== 'ready') return;
  const head = await loadVersionRow(tx, project.headVersionId);
  if (head && head.number > version.number) return;
  await tx.update(projects).set({ headVersionId: version.id }).where(eq(projects.id, project.id));
}

/**
 * 刪除版本（呼叫前須已鎖住專案列）：子版本改接到被刪版本的 parent，維持歷史連續；
 * 被刪的若是 head，改指向剩下編號最大的 ready 正式版本。
 */
export async function deleteVersionKeepingHistory(tx: DbLike, version: VersionRow): Promise<void> {
  await tx
    .update(prototypeVersions)
    .set({ parentVersionId: version.parentVersionId })
    .where(eq(prototypeVersions.parentVersionId, version.id));
  await tx.delete(prototypeVersions).where(eq(prototypeVersions.id, version.id));
  const [latest] = await tx
    .select({ id: prototypeVersions.id })
    .from(prototypeVersions)
    .where(
      and(
        eq(prototypeVersions.projectId, version.projectId),
        eq(prototypeVersions.status, 'ready'),
        eq(prototypeVersions.kind, 'published'),
      ),
    )
    .orderBy(desc(prototypeVersions.number))
    .limit(1);
  // 外鍵 ON DELETE SET NULL 已把指向被刪版本的 head 清掉
  await tx
    .update(projects)
    .set({ headVersionId: latest?.id ?? null })
    .where(and(eq(projects.id, version.projectId), isNull(projects.headVersionId)));
}

async function manifestOf(db: DbLike, versionId: string): Promise<Map<string, AssetManifestEntry>> {
  const rows = await db.select().from(assets).where(eq(assets.versionId, versionId));
  return new Map(
    rows.map((r) => [r.path, { path: r.path, sha256: r.sha256, size: r.size, mime: r.mime }]),
  );
}

function isTextDiffable(path: string, ...files: (AssetManifestEntry | undefined)[]): boolean {
  if (!(TEXT_DIFF_EXTENSIONS as readonly string[]).includes(extensionOf(path))) return false;
  return files.every((f) => !f || f.size <= VERSION_LIMITS.maxDiffFileBytes);
}

function assertSameProject(base: VersionRow, target: VersionRow): void {
  // 不同專案的版本一律當作不存在，不洩漏其他專案的版本 id
  if (base.projectId !== target.projectId) throw new AppError('NOT_FOUND');
}

/** 以 base 為基準、target 為目標的檔案層級差異（依內容雜湊，不讀檔）。 */
export async function diffVersions(
  db: DbLike,
  base: VersionRow,
  target: VersionRow,
): Promise<VersionDiffResponse> {
  assertSameProject(base, target);
  const [from, to] = await Promise.all([manifestOf(db, base.id), manifestOf(db, target.id)]);
  const changes: VersionFileChange[] = [];
  let unchangedCount = 0;
  const paths = [...new Set([...from.keys(), ...to.keys()])].sort();
  for (const path of paths) {
    const a = from.get(path);
    const b = to.get(path);
    if (a && b && a.sha256 === b.sha256) {
      unchangedCount += 1;
      continue;
    }
    const change: VersionFileChange['change'] = !a ? 'added' : !b ? 'removed' : 'modified';
    changes.push({
      path,
      change,
      ...(a ? { base: a } : {}),
      ...(b ? { target: b } : {}),
      textDiffable: isTextDiffable(path, a, b),
    });
  }
  return {
    base: { id: base.id, number: base.number },
    target: { id: target.id, number: target.number },
    identical: base.manifestHash === target.manifestHash,
    changes,
    unchangedCount,
  };
}

async function readText(storage: StorageAdapter, sha256: string): Promise<string> {
  const stream = await storage.get(sha256);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

/** 單一文字檔的逐行差異（unified diff hunks）。新增／刪除的檔案視為與空檔比較。 */
export async function diffVersionFile(
  deps: { db: DbLike; storage: StorageAdapter },
  base: VersionRow,
  target: VersionRow,
  path: string,
): Promise<VersionFileDiffResponse> {
  assertSameProject(base, target);
  const [a] = await deps.db
    .select()
    .from(assets)
    .where(and(eq(assets.versionId, base.id), eq(assets.path, path)));
  const [b] = await deps.db
    .select()
    .from(assets)
    .where(and(eq(assets.versionId, target.id), eq(assets.path, path)));
  if (!a && !b) throw new AppError('NOT_FOUND');
  if (a && b && a.sha256 === b.sha256)
    throw new AppError('BAD_REQUEST', '此檔案在兩個版本間沒有變更');
  if (!isTextDiffable(path, a, b)) {
    throw new AppError('BAD_REQUEST', '此檔案不是文字檔或超過大小上限，無法逐行比較');
  }
  const change: VersionFileChange['change'] = !a ? 'added' : !b ? 'removed' : 'modified';
  const [before, after] = await Promise.all([
    a ? readText(deps.storage, a.sha256) : Promise.resolve(''),
    b ? readText(deps.storage, b.sha256) : Promise.resolve(''),
  ]);
  const patch = structuredPatch(path, path, before, after, undefined, undefined, {
    context: VERSION_LIMITS.diffContextLines,
    timeout: DIFF_TIMEOUT_MS,
  });
  if (!patch) return { path, change, hunks: [], tooComplex: true };
  const hunks: DiffHunk[] = patch.hunks.map((h) => ({
    baseStart: h.oldStart,
    baseLines: h.oldLines,
    targetStart: h.newStart,
    targetLines: h.newLines,
    lines: h.lines
      // 「\ No newline at end of file」不是內容行
      .filter((l) => l[0] === ' ' || l[0] === '+' || l[0] === '-')
      .map((l) => ({ op: l[0] as ' ' | '+' | '-', text: l.slice(1) })),
  }));
  return { path, change, hunks, tooComplex: false };
}
