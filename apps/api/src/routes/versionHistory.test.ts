import type {
  PrototypeVersion,
  Project,
  VersionDiffResponse,
  VersionFileDiffResponse,
} from '@hpe/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assets, auditLog, prototypeVersions } from '../db/schema.js';
import { createHarness, zipUploadRequest, type Harness } from '../testing/harness.js';
import { buildZip, multipartBody } from '../testing/zip.js';
import { manifestHashOf } from '../versions/history.js';

let h: Harness;
let owner: string;
let other: string;
beforeAll(async () => {
  h = await createHarness();
  owner = await h.login('owner@example.com');
  other = await h.login('other@example.com');
});
afterAll(() => h.close());

const page = (title: string, body = '<p>內容</p>') =>
  `<!doctype html><title>${title}</title>\n<h1>${title}</h1>\n${body}\n`;

async function project(id: string) {
  const res = await h.app.inject({
    method: 'GET',
    url: `/projects/${id}`,
    headers: { cookie: owner },
  });
  return res.json() as { project: Project; versions: PrototypeVersion[] };
}

async function upload(projectId: string, html: string, message?: string) {
  const res = await h.app.inject({
    method: 'POST',
    url: `/projects/${projectId}/versions`,
    headers: { cookie: owner },
    payload: { html, ...(message !== undefined ? { message } : {}) },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { version: PrototypeVersion }).version;
}

describe('版本歷史：parent 與 head', () => {
  it('上傳的新版本接在 head 之後並成為 head；記錄來源、說明與 manifest 雜湊', async () => {
    const p = await h.createProject(owner, 'P-歷史');
    const v1 = await upload(p.id, page('一'));
    const v2 = await upload(p.id, page('二'), '  調整標題  ');
    expect(v1.parentVersionId).toBeNull();
    expect(v2.parentVersionId).toBe(v1.id);
    expect(v2).toMatchObject({ kind: 'published', source: 'upload', message: '調整標題' });
    expect(v1.message).toBeNull();

    const rows = await h.testDb.db.select().from(assets).where(eq(assets.versionId, v2.id));
    expect(v2.manifestHash).toBe(manifestHashOf(rows));
    expect((await project(p.id)).project.headVersionId).toBe(v2.id);
  });

  it('檔案上傳（multipart）也能附版本說明；過長的說明被拒絕', async () => {
    const p = await h.createProject(owner, 'P-說明');
    const send = (message: string) => {
      const { body, contentType } = multipartBody([
        { name: 'message', value: message },
        {
          name: 'file',
          filename: 'a.html',
          data: Buffer.from(page('A')),
          contentType: 'text/html',
        },
      ]);
      return h.app.inject({
        method: 'POST',
        url: `/projects/${p.id}/versions`,
        headers: { cookie: owner, 'content-type': contentType },
        payload: body,
      });
    };
    const ok = await send('第一版');
    expect(ok.statusCode, ok.body).toBe(201);
    expect((ok.json() as { version: PrototypeVersion }).version.message).toBe('第一版');
    expect((await send('長'.repeat(501))).statusCode).toBe(400);
  });

  it('新版本沿用 head 的 CDN 白名單與仍存在的入口頁', async () => {
    const p = await h.createProject(owner, 'P-沿用');
    const zip1 = buildZip({ 'a.html': page('A'), 'b.html': page('B') });
    const req = zipUploadRequest(zip1, { entryPage: 'b.html' });
    const first = await h.app.inject({
      method: 'POST',
      url: `/projects/${p.id}/versions`,
      headers: { cookie: owner, 'content-type': req.contentType },
      payload: req.body,
    });
    const v1 = (first.json() as { version: PrototypeVersion }).version;
    await h.app.inject({
      method: 'PATCH',
      url: `/versions/${v1.id}`,
      headers: { cookie: owner },
      payload: { cdnAllowlist: ['https://cdn.jsdelivr.net'] },
    });

    const zip2 = buildZip({ 'a.html': page('A2'), 'b.html': page('B2') });
    const req2 = zipUploadRequest(zip2);
    const second = await h.app.inject({
      method: 'POST',
      url: `/projects/${p.id}/versions`,
      headers: { cookie: owner, 'content-type': req2.contentType },
      payload: req2.body,
    });
    const v2 = (second.json() as { version: PrototypeVersion }).version;
    expect(v2.status).toBe('ready');
    expect(v2.entryPage).toBe('b.html');
    expect(v2.cdnAllowlist).toEqual(['https://cdn.jsdelivr.net']);
  });

  it('入口未決定的版本不會成為 head，選定入口後才成為 head', async () => {
    const p = await h.createProject(owner, 'P-入口');
    const v1 = await upload(p.id, page('一'));
    const zip = buildZip({ 'x.html': page('X'), 'y.html': page('Y') });
    const req = zipUploadRequest(zip);
    const res = await h.app.inject({
      method: 'POST',
      url: `/projects/${p.id}/versions`,
      headers: { cookie: owner, 'content-type': req.contentType },
      payload: req.body,
    });
    const v2 = (res.json() as { version: PrototypeVersion }).version;
    expect(v2.status).toBe('processing');
    expect((await project(p.id)).project.headVersionId).toBe(v1.id);

    await h.app.inject({
      method: 'PATCH',
      url: `/versions/${v2.id}`,
      headers: { cookie: owner },
      payload: { entryPage: 'y.html' },
    });
    expect((await project(p.id)).project.headVersionId).toBe(v2.id);
  });

  it('刪除中間版本：子版本改接到它的 parent；刪除 head：改指向剩下最新的版本', async () => {
    const p = await h.createProject(owner, 'P-刪除');
    const v1 = await upload(p.id, page('一'));
    const v2 = await upload(p.id, page('二'));
    const v3 = await upload(p.id, page('三'));

    await h.app.inject({ method: 'DELETE', url: `/versions/${v2.id}`, headers: { cookie: owner } });
    let d = await project(p.id);
    expect(d.versions.find((v) => v.id === v3.id)?.parentVersionId).toBe(v1.id);
    expect(d.project.headVersionId).toBe(v3.id);

    await h.app.inject({ method: 'DELETE', url: `/versions/${v3.id}`, headers: { cookie: owner } });
    d = await project(p.id);
    expect(d.project.headVersionId).toBe(v1.id);

    await h.app.inject({ method: 'DELETE', url: `/versions/${v1.id}`, headers: { cookie: owner } });
    d = await project(p.id);
    expect(d.project.headVersionId).toBeNull();
  });
});

describe('還原版本', () => {
  it('以舊版內容建立新版本（不改寫歷史），成為 head，並寫入稽核紀錄', async () => {
    const p = await h.createProject(owner, 'P-還原');
    const v1 = await upload(p.id, page('一'));
    const v2 = await upload(p.id, page('二'));

    const res = await h.app.inject({
      method: 'POST',
      url: `/versions/${v1.id}/restore`,
      headers: { cookie: owner },
    });
    expect(res.statusCode, res.body).toBe(201);
    const v3 = (res.json() as { version: PrototypeVersion }).version;
    expect(v3).toMatchObject({
      number: 3,
      parentVersionId: v2.id,
      source: 'restore',
      message: '還原自 v1',
      manifestHash: v1.manifestHash,
      entryPage: v1.entryPage,
      status: 'ready',
    });
    expect(v3.contentKey).not.toBe(v1.contentKey);

    const files = await h.testDb.db.select().from(assets).where(eq(assets.versionId, v3.id));
    const orig = await h.testDb.db.select().from(assets).where(eq(assets.versionId, v1.id));
    expect(files.map((f) => [f.path, f.sha256])).toEqual(orig.map((f) => [f.path, f.sha256]));

    const d = await project(p.id);
    expect(d.project.headVersionId).toBe(v3.id);
    expect(d.versions.map((v) => v.number)).toEqual([1, 2, 3]);

    const audit = await h.testDb.db.select().from(auditLog).where(eq(auditLog.target, v3.id));
    expect(audit[0]?.action).toBe('version.restore');

    // 被還原的舊版之後刪除，新版本的檔案仍在（blob 有其他參照，不會被 GC）
    await h.app.inject({ method: 'DELETE', url: `/versions/${v1.id}`, headers: { cookie: owner } });
    for (const f of files) expect(await h.storage.has(f.sha256)).toBe(true);
  });

  it('內容與目前版本相同時回 409；未就緒的版本與他人的版本不能還原', async () => {
    const p = await h.createProject(owner, 'P-還原限制');
    const v1 = await upload(p.id, page('一'));
    const same = await h.app.inject({
      method: 'POST',
      url: `/versions/${v1.id}/restore`,
      headers: { cookie: owner },
    });
    expect(same.statusCode).toBe(409);

    const zip = buildZip({ 'x.html': page('X'), 'y.html': page('Y') });
    const req = zipUploadRequest(zip);
    const pending = await h.app.inject({
      method: 'POST',
      url: `/projects/${p.id}/versions`,
      headers: { cookie: owner, 'content-type': req.contentType },
      payload: req.body,
    });
    const processing = (pending.json() as { version: PrototypeVersion }).version;
    const notReady = await h.app.inject({
      method: 'POST',
      url: `/versions/${processing.id}/restore`,
      headers: { cookie: owner },
    });
    expect(notReady.statusCode).toBe(400);

    const foreign = await h.app.inject({
      method: 'POST',
      url: `/versions/${v1.id}/restore`,
      headers: { cookie: other },
    });
    expect(foreign.statusCode).toBe(404);
  });
});

describe('版本比較', () => {
  it('檔案層級差異：新增、刪除、修改與未變更數量', async () => {
    const p = await h.createProject(owner, 'P-比較');
    const z1 = zipUploadRequest(
      buildZip({ 'index.html': page('首頁'), 'a.css': 'a{}', 'old.js': '1', 'logo.png': 'PNG1' }),
    );
    const z2 = zipUploadRequest(
      buildZip({
        'index.html': page('首頁'),
        'a.css': 'a{color:red}',
        'new.js': '2',
        'logo.png': 'PNG2',
      }),
    );
    const post = async (z: ReturnType<typeof zipUploadRequest>) =>
      (
        (
          await h.app.inject({
            method: 'POST',
            url: `/projects/${p.id}/versions`,
            headers: { cookie: owner, 'content-type': z.contentType },
            payload: z.body,
          })
        ).json() as { version: PrototypeVersion }
      ).version;
    const v1 = await post(z1);
    const v2 = await post(z2);

    const res = await h.app.inject({
      method: 'GET',
      url: `/versions/${v2.id}/diff?base=${v1.id}`,
      headers: { cookie: owner },
    });
    expect(res.statusCode, res.body).toBe(200);
    const diff = res.json() as VersionDiffResponse;
    expect(diff.identical).toBe(false);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.changes.map((c) => [c.path, c.change, c.textDiffable])).toEqual([
      ['a.css', 'modified', true],
      ['logo.png', 'modified', false],
      ['new.js', 'added', true],
      ['old.js', 'removed', true],
    ]);

    const self = await h.app.inject({
      method: 'GET',
      url: `/versions/${v2.id}/diff?base=${v2.id}`,
      headers: { cookie: owner },
    });
    expect((self.json() as VersionDiffResponse).identical).toBe(true);
  });

  it('逐行差異：回傳 unified hunks；不能比較二進位檔或未變更的檔案', async () => {
    const p = await h.createProject(owner, 'P-逐行');
    const before = [
      '<!doctype html>',
      '<title>T</title>',
      ...Array.from({ length: 20 }, (_, i) => `<p>${i}</p>`),
    ];
    const after = [...before];
    after[10] = '<p>已修改</p>';
    const v1 = await upload(p.id, before.join('\n') + '\n');
    const v2 = await upload(p.id, after.join('\n') + '\n');

    const res = await h.app.inject({
      method: 'GET',
      url: `/versions/${v2.id}/diff/file?base=${v1.id}&path=index.html`,
      headers: { cookie: owner },
    });
    expect(res.statusCode, res.body).toBe(200);
    const fd = res.json() as VersionFileDiffResponse;
    expect(fd.tooComplex).toBe(false);
    expect(fd.hunks).toHaveLength(1);
    const lines = fd.hunks[0]!.lines;
    expect(lines.filter((l) => l.op === '-')).toEqual([{ op: '-', text: '<p>8</p>' }]);
    expect(lines.filter((l) => l.op === '+')).toEqual([{ op: '+', text: '<p>已修改</p>' }]);
    expect(lines.filter((l) => l.op === ' ')).toHaveLength(6);
    expect(fd.hunks[0]).toMatchObject({ baseStart: 8, targetStart: 8 });

    const unchanged = await h.app.inject({
      method: 'GET',
      url: `/versions/${v2.id}/diff/file?base=${v2.id}&path=index.html`,
      headers: { cookie: owner },
    });
    expect(unchanged.statusCode).toBe(400);
  });

  it('不同專案的版本不能互相比較；分享連結使用者不能使用比較', async () => {
    const a = await h.createProject(owner, 'P-A');
    const b = await h.createProject(owner, 'P-B');
    const va = await upload(a.id, page('A'));
    const vb = await upload(b.id, page('B'));
    const cross = await h.app.inject({
      method: 'GET',
      url: `/versions/${va.id}/diff?base=${vb.id}`,
      headers: { cookie: owner },
    });
    expect(cross.statusCode).toBe(404);

    const share = await h.createShare(owner, a.id, 'viewer');
    const shared = await h.app.inject({
      method: 'GET',
      url: `/versions/${va.id}/diff?base=${va.id}`,
      headers: { 'x-share-token': share.token },
    });
    expect(shared.statusCode).toBe(403);
  });
});

describe('分享連結只看得到正式版本', () => {
  it('待審 proposal 不會出現在分享清單，也無法直接存取', async () => {
    const p = await h.createProject(owner, 'P-proposal');
    const v1 = await upload(p.id, page('一'));
    const v2 = await upload(p.id, page('二'));
    await h.testDb.db
      .update(prototypeVersions)
      .set({ kind: 'proposal' })
      .where(eq(prototypeVersions.id, v2.id));

    const share = await h.createShare(owner, p.id, 'viewer');
    const resolved = await h.app.inject({ method: 'GET', url: `/share/${share.token}` });
    const body = resolved.json() as { versions: PrototypeVersion[] };
    expect(body.versions.map((v) => v.id)).toEqual([v1.id]);

    for (const url of [`/versions/${v2.id}`, `/versions/${v2.id}/threads`]) {
      const res = await h.app.inject({
        method: 'GET',
        url,
        headers: { 'x-share-token': share.token },
      });
      expect(res.statusCode, url).toBe(404);
    }
    const ownerView = await h.app.inject({
      method: 'GET',
      url: `/versions/${v2.id}`,
      headers: { cookie: owner },
    });
    expect(ownerView.statusCode).toBe(200);
  });
});
