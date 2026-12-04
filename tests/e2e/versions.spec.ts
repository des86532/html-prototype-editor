import { expect, test, type Page } from '@playwright/test';
import { ORIGINS } from './stack';
import { createProjectViaUi, login, viewerHandles } from './helpers';

/**
 * 版本歷史：貼上原始碼匯入兩版（附版本說明）→ 時間軸 → 比較檔案與逐行差異 →
 * 還原 v1 成為 v3（目前版本）→ 分享連結預設開啟目前版本。
 */
test.describe.configure({ mode: 'serial' });

const page1 = '<!doctype html><title>版本</title><h1>第一版標題</h1>\n<p>不變的段落</p>\n';
const page2 = '<!doctype html><title>版本</title><h1>第二版標題</h1>\n<p>不變的段落</p>\n';

async function importSource(page: Page, html: string, message: string, n: number) {
  await page.getByRole('button', { name: '匯入新版本' }).click();
  await page.getByRole('tab', { name: '貼上原始碼' }).click();
  await page.getByLabel('HTML 原始碼').fill(html);
  await page.getByLabel('版本說明（選填）').fill(message);
  await page.getByRole('button', { name: '匯入', exact: true }).click();
  await expect(page.getByText(`已匯入 v${n}`)).toBeVisible();
  await page.getByRole('button', { name: '完成' }).click();
}

const versionRow = (page: Page, n: number) =>
  page.locator('li', { has: page.getByText(`v${n}`, { exact: true }) });

test('版本時間軸、比較與還原；分享連結開啟目前版本', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await context.newPage();
  page.on('dialog', (d) => {
    throw new Error(`unexpected native dialog: ${d.message()}`);
  });
  await login(page, `versions-${Date.now()}@example.com`);
  const projectId = await createProjectViaUi(page, 'E2E 版本');

  await importSource(page, page1, '初版', 1);
  await importSource(page, page2, '改標題', 2);

  await expect(versionRow(page, 2).getByText('目前版本')).toBeVisible();
  await expect(versionRow(page, 2).getByText('改標題')).toBeVisible();
  await expect(versionRow(page, 1).getByText('目前版本')).toHaveCount(0);

  // 比較 v2 與上一版：一個檔案修改，逐行差異列出被換掉的標題
  await page.getByRole('button', { name: '比較 v2' }).click();
  const dialog = page.getByRole('dialog', { name: '比較版本' });
  await expect(dialog.getByText('1 個檔案有變更，0 個未變更。')).toBeVisible();
  await dialog.getByRole('button', { name: /index\.html/ }).click();
  await expect(dialog.getByText('<title>版本</title><h1>第一版標題</h1>')).toBeVisible();
  await expect(dialog.getByText('<title>版本</title><h1>第二版標題</h1>')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('version-diff.png') });
  await dialog.getByRole('button', { name: '關閉' }).click();

  // 還原 v1：產生 v3 並成為目前版本
  await page.getByRole('button', { name: '還原成 v1' }).click();
  await page.getByRole('button', { name: '確認還原' }).click();
  await expect(versionRow(page, 3).getByText('目前版本')).toBeVisible();
  await expect(versionRow(page, 3).getByText('還原自 v1')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('version-timeline.png'), fullPage: true });

  // 分享連結沒指定版本時開啟目前版本（v3 = v1 的內容）
  const res = await page.request.post(`${ORIGINS.api}/projects/${projectId}/share-links`, {
    data: { role: 'viewer' },
  });
  const { url } = (await res.json()) as { url: string };
  const guest = await browser.newPage();
  await guest.goto(url);
  await expect(viewerHandles(guest).frame.locator('h1')).toHaveText('第一版標題');
  await guest.close();
  await context.close();
});
