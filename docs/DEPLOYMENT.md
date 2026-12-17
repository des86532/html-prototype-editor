# 部署：Mac mini（只開放 tailnet）＋ Google 登入

正式環境只給自己用：整個服務跑在 Mac mini 上，只有同一個 Tailscale tailnet 的裝置連得到，不對公網開放。

## 拓撲

```mermaid
flowchart LR
  B["瀏覽器（tailnet 裝置）"] -->|"https://hpe.nail-it-tech.cc<br/>https://{key}.hpe.nail-it-tech.cc"| TS["Tailscale Service<br/>svc:html-prototype-editor（TCP 443）"]
  TS -->|"127.0.0.1:8443"| CD["Caddy<br/>TLS（萬用憑證）"]
  CD -->|"/ → 靜態檔 apps/web/dist"| W["前端"]
  CD -->|"/api/* → 去掉前綴"| A["API :5175"]
  CD -->|"*.hpe…"| C["Content server :5174"]
  C -->|"http://127.0.0.1:5175/internal/*"| A
  A --> D[("Postgres")]
  A --> S[("storage 目錄")]
  B -->|"Google 登入"| G[Google]
```

| 網域 | 用途 |
|---|---|
| `hpe.nail-it-tech.cc` | 主應用。`/api/*` 由 Caddy 去掉前綴後轉給 API，瀏覽器只看到這一個 origin，session cookie 是第一方 |
| `{contentKey}.hpe.nail-it-tech.cc` | prototype 內容（設計 D1：獨立於主應用的網域）。`CONTENT_BASE_DOMAIN=hpe.nail-it-tech.cc` |

兩個名稱在 Cloudflare DNS 都是 A 記錄、指向 Tailscale Service 的 IP（100.x），**不開 Cloudflare 代理**（灰色雲）。不在 tailnet 的裝置解析得到 IP 但連不進來。TLS 由 Caddy 用 Cloudflare DNS 驗證向 Let's Encrypt 申請（含 `*.hpe.nail-it-tech.cc` 萬用憑證），自動續期。

## 1. 後端機器（Mac mini）

前置：Node ≥ 22、pnpm、Postgres（本機或 `docker compose up -d`）、Tailscale、Caddy（含 `caddy-dns/cloudflare` 模組）。

```bash
git clone … && cd html-prototype-editor
pnpm install && pnpm build     # frame-agent / export-viewer 的產物是執行時需要的
```

在 repo 根目錄建立 `.env`（不要 commit）：

```ini
NODE_ENV=production
APP_ORIGIN=https://hpe.nail-it-tech.cc
# 使用者的瀏覽器看到的 API 位址（含 /api 前綴）；Google redirect URI 與 OAuth cookie Path 由它推導
API_ORIGIN=https://hpe.nail-it-tech.cc/api
# 前端建置用：同源的 /api（Caddy 代理）
VITE_API_ORIGIN=/api
# content server → API 的內部通道，走本機，不經公網
API_INTERNAL_ORIGIN=http://127.0.0.1:5175
CONTENT_BASE_DOMAIN=hpe.nail-it-tech.cc
TRUST_PROXY=true

DATABASE_URL=postgres://localhost:5432/hpe
STORAGE_DRIVER=fs
STORAGE_FS_ROOT=.data/storage

SESSION_SECRET=<至少 32 字元的隨機字串>
INTERNAL_TOKEN=<隨機字串>
GOOGLE_CLIENT_ID=…
GOOGLE_CLIENT_SECRET=…
# 不要設 DEV_LOGIN：NODE_ENV=production 時設了會直接啟動失敗
```

啟動（API 與 content 預設只監聽 127.0.0.1，由 Caddy 連入，不對區網開放）：

```bash
pnpm db:migrate
pnpm --filter @hpe/api start      # :5175
pnpm --filter @hpe/content start  # :5174
```

要常駐、開機自動啟動、當機重啟，可用 pm2：`pm2 start "pnpm --filter @hpe/api start" --name hpe-api`（content 同理），再 `pm2 startup && pm2 save`。

目前 Mac mini 的做法：正式環境是獨立的 clone `~/hpe-prod`（放內建磁碟；launchd 讀外接碟可能卡在 macOS 授權視窗），由 launchd 常駐：`com.nail-it-tech.hpe.api`、`com.nail-it-tech.hpe.content`、`com.nail-it-tech.hpe.postgres`（port 5439）、`com.nail-it-tech.hpe.caddy`。

### 更新正式環境

不要在 `~/hpe-prod` 直接改程式；合併到 `main` 後，在任一 clone 執行：

```bash
scripts/deploy-macmini.sh              # 預覽：列出待部署的 commit 與 DB migration，不做變更
scripts/deploy-macmini.sh --apply      # 備份 DB → fast-forward 到 origin/main → install/build → db:migrate → 移除 devDependencies → 重啟 launchd → 同步 Caddy 設定 → /healthz 檢查
```

- 前端在 `pnpm build` 時依 `.env` 建置到 `apps/web/dist`，Caddy 直接提供，不需另外部署。
- 建置產生的 `_headers`（CSP 等）會轉成 `~/.config/html-prototype-editor/web-headers.caddy`；它或 `deploy/macmini/Caddyfile` 有變動時才重啟 Caddy。
- 建置完會 `pnpm install --prod` 移除建置工具，下次部署再裝回來。
- DB 備份放在 `~/hpe-prod/.data/backups/`。健康檢查失敗時，腳本會印出回滾指令（`git reset --hard <舊 commit>` 加 `pg_restore`）。

## 2. Caddy 與 Tailscale Service

1. Caddy（含 Cloudflare DNS 模組）放在 `~/.local/bin/caddy`：

   ```bash
   curl -fL -o ~/.local/bin/caddy "https://caddyserver.com/api/download?os=darwin&arch=arm64&p=github.com%2Fcaddy-dns%2Fcloudflare"
   chmod +x ~/.local/bin/caddy
   ```

2. Cloudflare API token：`Zone · DNS · Edit` 與 `Zone · Zone · Read`，只限 `nail-it-tech.cc`。依 `deploy/macmini/caddy.env.example` 建立 `~/.config/html-prototype-editor/caddy.env`（`chmod 600`）。

3. launchd：

   ```bash
   sed -e "s#__CADDY_BIN__#$HOME/.local/bin/caddy#" \
       -e "s#__CADDY_DIR__#$HOME/.config/html-prototype-editor#g" \
       -e "s#__LOG_DIR__#$HOME/Library/Logs#g" \
       deploy/macmini/com.nail-it-tech.hpe.caddy.plist > ~/Library/LaunchAgents/com.nail-it-tech.hpe.caddy.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.nail-it-tech.hpe.caddy.plist
   ```

   第一次執行 `scripts/deploy-macmini.sh --apply` 會把 `Caddyfile` 與 `web-headers.caddy` 放進 `~/.config/html-prototype-editor/` 並重啟 Caddy。Caddy 只監聽 `127.0.0.1:8443`，憑證存在 `~/Library/Application Support/Caddy`。

4. Tailscale Service：在 admin console → Services 建立 `html-prototype-editor`（port `tcp:443`），再在 Mac mini 上以 TCP 原樣轉給 Caddy（TLS 由 Caddy 處理）：

   ```bash
   tailscale serve --service=svc:html-prototype-editor --tcp=443 tcp://127.0.0.1:8443
   ```

   Mac mini 自己的 443 已給其他服務使用，所以用獨立的 Service IP。**不要**執行 `tailscale serve reset`，會清掉同一台機器上其他服務的設定。

5. Cloudflare DNS：`hpe` 與 `*.hpe` 兩筆 A 記錄指向 Service 的 IP（`tailscale serve status --json` 或 admin console 可查），Proxy status 設為 **DNS only**。

## 3. Google OAuth client

Google Cloud Console → APIs & Services → Credentials → OAuth client ID → **Web application**：

- **Authorized redirect URI**：`https://hpe.nail-it-tech.cc/api/auth/google/callback`
- Authorized JavaScript origins：不需要（走 server-side code flow）

OAuth consent screen 在測試期維持 **Testing**，把測試者的 Gmail 加進 Test users（最多 100 人）：沒被加入的帳號 Google 會直接擋下，等於一份免費的邀請名單。公開前再切到 In production。

## 4. 驗證（在 tailnet 裝置上）

```bash
curl -i https://hpe.nail-it-tech.cc/api/me
# → 401 {"error":{"code":"UNAUTHENTICATED",…}}   （代理與後端都通）
curl -i https://hpe.nail-it-tech.cc/api/auth/google
# → 302 location: https://accounts.google.com/…，set-cookie: hpe_oauth=…; Path=/api/auth/google
curl -i https://hpe.nail-it-tech.cc/api/internal/content/x
# → 404（代理不轉發 /internal）
```

再用瀏覽器開 `https://hpe.nail-it-tech.cc/projects`，應被導到 `/login`；點「使用 Google 登入」→ 選帳號 → 回到 `/projects`。上傳一個 HTML，確認預覽 iframe 載入 `https://{key}.hpe.nail-it-tech.cc/`。

## 已知限制

- 經 Tailscale Service 轉入時，API 看到的來源 IP 都是 `127.0.0.1`，限流等於所有裝置共用一份額度；只有自己使用時影響不大。
- 後端機器關機或斷網時整個服務不可用；`.data/storage` 與 Postgres 需自行備份。
- `apps/web/functions/`（Pages Function）與 `pnpm deploy:web` 是先前 Cloudflare Pages 部署用的，正式環境已不使用。
