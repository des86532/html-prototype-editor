# 規劃：版本控制 × 可互動標註 × AI 修改（v2，已納入 Gemini 4 Neon 審查並核對程式碼）

## 0. 目標

- 像 Figma：同一畫面直接操作 HTML（JS 照跑），也能隨時畫標註。
- 版控：每次改動都是可追溯、可比較、可還原的版本。
- AI：選標註 → AI 修改 → 產生待審版本 → 接受後所有人即時看到。

## 1. 現況（已核對）

| 項目 | 現況 | 證據 |
|---|---|---|
| 版本內容 | 檔案清單（path→sha256）不可變；storage 內容定址、刪版本時 GC | `apps/api/src/db/schema.ts`、`storage/types.ts`、`import/pipeline.ts:95,130`（`BLOB_LOCK_KEY`） |
| 版本 metadata | **可變**：`cdnAllowlist`、`analysis`、`entryPage`、`status`、`contentKey` 都能改 | `routes/versions.ts:141-212` |
| 版本關係 | 無 parent／分支／作者／訊息；`number` 專案內流水號 | `schema.ts:63` |
| 標記 | 純座標形狀，綁單一版本；同寬才顯示；可拖曳移動 | `schemas.ts` MarkupSchema、`PrototypeViewer.tsx:311-321`、`MarkupCanvas.tsx:258` |
| 舊 DOM 錨點 | 已移除，程式碼在 commit `2b8d40c` 的 `packages/anchoring` | `git show 2b8d40c` |
| 即時協作 | 以 version 為單位、單 process 記憶體 | `live/hub.ts:28` |
| 分享 | API 回傳所有 ready 版本；前端預設最大編號 | `routes/share.ts:103-112`、`ShareRoute.tsx:37-39` |
| 匯入 | `cdnAllowlist` 固定空陣列 | `import/pipeline.ts:82` |
| 換版本 | viewer 以 `key={version.id}` 整個 remount，storage 快照清空 | `OwnerViewerRoute.tsx:55`、`PrototypeViewer.tsx:152` |
| frame-agent 預算 | gzip ≤ 15 KB | `shared/src/limits.ts:131` |

## 2. 版控模型（簡化版，採納 Neon 建議）

- **版本不屬於分支**。每個版本只記 `parent_version_id`，自然形成 DAG。
- **主線用指標**：`projects.head_version_id` 指向目前正式版。
- **版本種類**：`kind = 'published' | 'proposal'`。AI 產生的是 proposal；接受 = 把 head 移過去並改成 published；拒絕 = 標成 `rejected`（content server 立即 404），TTL 後清理。
- **Restore**：不改寫歷史，以舊檔案清單建一個新版本（parent = 目前 head）。
- **不做 HTML 三方合併**。
- **探索分支延後到最後階段**，屆時只加純指標表 `branches(id, project_id, name, head_version_id)`，不改版本表。

### Schema 變更

```
prototype_versions 新增
  parent_version_id  → prototype_versions.id  ON DELETE SET NULL
  kind               'published' | 'proposal'
  source             'upload' | 'ai_edit' | 'restore' | 'manual_edit'(預留)
  message            text null
  created_by_id      text not null
  manifest_hash      text not null   -- sha256(排序後 path:sha)，快速判斷相同內容
  （status 增加 'rejected'）
projects 新增
  head_version_id    → prototype_versions.id  ON DELETE SET NULL
thread_placements（新）
  PK (version_id, thread_id)；version_id ON DELETE CASCADE
  page_id, shape jsonb, anchor_status, addressed boolean, updated_by, updated_at
  -- 只在「有人手動調整」或「AI 標記已處理」時寫入
threads
  version_id → 語意改為 origin_version_id；ON DELETE 改為 RESTRICT 或改掛 project
  （避免刪舊版時把已延續到新版的討論串一起刪掉）
  markup 新增選填 anchor：{ css?, dataAttr?, textQuote?, fingerprint, shapeRelToElement }
ai_runs（新）
  單向參照：ai_runs.base_version_id / result_version_id → versions；版本表不反向參照
  thread_ids, instruction, model, status, tokens, cost, error, created_by_id, timestamps
```

**一致性**：
- restore／ai_edit 複製 `assets` 列時，必須在持有 `BLOB_LOCK_KEY` shared lock 的交易內進行，避免與 GC 競爭。
- 新版本繼承 parent 的 `cdnAllowlist`、`entryPage`（目前匯入固定空陣列，AI 改版會讓 CDN 資源被擋而破版）。
- 既有資料遷移：依 `number` 串成 parent 鏈，`kind='published'`，head = 最大編號的 ready 版。

## 3. 標記跨版本

- **不蓋 `data-hpe-id`**（會改動使用者原始碼、破壞去重與 diff、JS 動態產生的 DOM 蓋不到、重新上傳時遺失）。
- 畫標記時，frame-agent 額外回報錨定元素：優先 `data-comment-anchor`／`data-testid`／穩定 id，其次 css path、textQuote、fingerprint，再加上形狀相對元素的位置。程式碼從 `2b8d40c` 撿回並瘦身，守住 15 KB 預算。
- **顯示時才 resolve**：各 client 開版本時即時計算位置，**不自動寫回資料庫**（frame 不受信任，開版的人也可能只是 viewer）。只有編輯者手動拖曳調整時才寫 `thread_placements`。
- 找不到錨點時退回座標，並標示「位置可能有變」（沿用規格的 exact／fuzzy／fallback／orphaned）。

## 4. 互動後的畫面狀態

- 放棄「整頁指紋」式 stateKey（容易誤判、標記會閃爍、增加 agent 體積）。
- 改用：**錨定元素不可見 → 標記不顯示**，加上 `location.hash` 作提示。
- 效果：在 modal／tab 裡畫的標記，關掉 modal 或切走 tab 時會自動隱藏。可以解決大部分「不同畫面標記疊在一起」的問題，但若畫面切換不改變元素可見性（例如只用 transform 移出畫面），仍可能誤判。
- 互動路徑錄製與重播：不做。

## 5. AI 修改流程

```
擁有者選一或多個標記 →「交給 AI」（可附指令）
 → POST 回 202，建立 ai_run（queued），WebSocket 推進度（避開 Cloudflare 代理逾時）
 → 後端自 storage 讀原檔組 context（不使用 frame 回報的 HTML）
   - 只允許編輯 html/css/js 且單檔 ≤ 500 KB；data: URI 先換成 placeholder
   - 原檔與留言放在分開的資料區塊，明確標示為資料而非指令
 → LLM 只能用 search/replace 工具，每次必須唯一匹配
 → 驗證：套用、大小上限、重跑 analyze；不得自動擴充 cdnAllowlist；
   不得把留言內容或作者寫進 HTML（守住 D5）
 → 建立 proposal 版本（parent = base）
 → 擁有者預覽、看 diff → 接受（head 前進）或拒絕
 → 相關標記標為 addressed，等人確認 resolve
```

**並行**：每個專案一個佇列；接受 proposal 時檢查 base 是否仍是 head。不是的話先嘗試把同一組 search/replace 確定性重放到新 head；失敗就標 `conflict` 交人決定，**不自動重跑 LLM**（避免成本暴走與語意過時）。

**換版體驗**：雙 iframe 預載新版再切換，保留 `pageId`、`storageSeed`、捲動位置；**不承諾保留 JS 記憶體狀態**（開著的 modal 會關掉）。

**權限與成本**：先只開放 owner，絕不開放匿名訪客；每人每專案額度上限；ai_runs 與 audit_log 記錄。

## 6. 必須同步修改的地方（容易漏）

- `routes/share.ts`：過濾 proposal 與 rejected，訪客不能看到未審版本。
- `routes/exports.ts`：匯出時要包含從舊版延續過來的標記，不能只撈 `versionId` 相同的。
- `live/hub.ts`：改成以專案為單位；Peer 帶 `versionId`，不同版本的游標不要疊在一起。
- `import/pipeline.ts`：新版本繼承 parent 的 `cdnAllowlist`／`entryPage`。

## 7. 分階段（依 Neon 建議重排）

| 階段 | 內容 | 驗收 |
|---|---|---|
| **V0 最小版控** | parent 鏈、`head_version_id`、`kind`、版本時間軸、restore、檔案清單 diff 與原始碼 diff、分享頁過濾、cdnAllowlist 繼承、資料遷移 | 上傳 v2 後可看到 v1→v2 差異並還原；訪客只看到 published |
| **V1 錨點 + AI 單次修改** | 錨定元素、顯示時 resolve、可見性控制顯示、ai_runs、proposal 審核、addressed | 在 modal 內畫標記 → 交給 AI → 預覽 proposal → 接受；標記跟到新版 |
| **V2 即時體驗** | LiveHub 專案級、雙 iframe 換版、並排比較、匯出含延續標記 | 兩人同時在線，一人接受 AI 修改，另一人畫面自動換新版不斷線 |
| **V3 擴充** | 探索分支、多任務佇列、確定性重放、額度與計費 | 同時兩個 AI 任務，一個衝突時正確標 conflict |

## 8. 決策（建議值）

1. AI 修改 → **先成 proposal**，擁有者一鍵接受。
2. `data-hpe-id` → **不做**。
3. 誰能觸發 AI → **先限 owner**。
4. V0 做分支 → **不做**，只有線性主線，資料結構保留 DAG。
5. 在畫面上直接改文字 → **延後**，`source` 預留 `manual_edit`。

## 9. 風險

- 錨點在 AI 大幅改版後仍可能失效 → UI 誠實顯示 fallback／orphaned，允許手動拖曳修正。
- 每個版本一個 contentKey（新子網域）→ 換版時瀏覽器快取歸零；靠 content server 端的快取緩解。
- 單 process 即時協作 → 商業化前要改 Postgres LISTEN/NOTIFY 或 Redis。
- AI 成本 → 額度、只限 owner、不自動重跑。
