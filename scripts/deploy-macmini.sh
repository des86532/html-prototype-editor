#!/usr/bin/env bash
# 把 Mac mini 上的正式環境（預設 ~/hpe-prod）更新到 origin/main，並重啟後端。
# 正式環境只透過本腳本更新，不在 ~/hpe-prod 直接改程式。
#
#   scripts/deploy-macmini.sh           只列出待部署的 commit 與 migration，不做任何變更
#   scripts/deploy-macmini.sh --apply   實際部署：備份 DB → 更新程式 → install/build → migrate
#                                       → 只留執行期套件 → 重啟 → 同步 Caddy 設定 → 健康檢查
#
# 可用 HPE_PROD_DIR、HPE_CADDY_DIR、CADDY_BIN 覆寫預設路徑。
set -euo pipefail

PROD_DIR="${HPE_PROD_DIR:-$HOME/hpe-prod}"
CADDY_DIR="${HPE_CADDY_DIR:-$HOME/.config/html-prototype-editor}"
CADDY_BIN="${CADDY_BIN:-$HOME/.local/bin/caddy}"
SCRIPT_REPO="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="origin/main"
LABELS=(com.nail-it-tech.hpe.api com.nail-it-tech.hpe.content)
CADDY_LABEL="com.nail-it-tech.hpe.caddy"
HEALTH_URL="http://127.0.0.1:5175/healthz"
PG_DUMP="/opt/homebrew/opt/postgresql@17/bin/pg_dump"
BACKUP_DIR="$PROD_DIR/.data/backups"

apply=false
for arg in "$@"; do
  case "$arg" in
    --apply) apply=true ;;
    *) echo "unknown option: $arg" >&2; exit 64 ;;
  esac
done

# 把前端建置產生的 _headers（CSP 等）轉成 Caddy 片段，連同 Caddyfile 同步到 $CADDY_DIR；
# 有變動才重啟 Caddy。尚未建立 caddy.env（未改用 Caddy）時略過。
sync_caddy() {
  if [[ ! -f "$CADDY_DIR/caddy.env" ]]; then
    echo "（略過 Caddy：找不到 $CADDY_DIR/caddy.env）"
    return
  fi
  local caddyfile="$PROD_DIR/deploy/macmini/Caddyfile"
  [[ -f "$caddyfile" ]] || caddyfile="$SCRIPT_REPO/deploy/macmini/Caddyfile"
  local headers="$PROD_DIR/apps/web/dist/_headers"
  if grep -q '"' "$headers"; then
    echo "✖ $headers 含有雙引號，無法轉成 Caddy 片段" >&2
    exit 1
  fi
  local tmp changed=false
  tmp="$(mktemp)"
  {
    echo 'header {'
    awk 'NR > 1 && /^  [A-Za-z-]+: / { sub(/^  /, ""); i = index($0, ": "); printf "\t%s \"%s\"\n", substr($0, 1, i - 1), substr($0, i + 2) }' "$headers"
    echo '}'
  } >"$tmp"
  if cmp -s "$tmp" "$CADDY_DIR/web-headers.caddy"; then
    rm "$tmp"
  else
    chmod 644 "$tmp"
    mv "$tmp" "$CADDY_DIR/web-headers.caddy"
    changed=true
  fi
  if ! cmp -s "$caddyfile" "$CADDY_DIR/Caddyfile"; then
    cp "$caddyfile" "$CADDY_DIR/Caddyfile"
    changed=true
  fi
  if $changed; then
    "$CADDY_BIN" validate --config "$CADDY_DIR/Caddyfile" --adapter caddyfile --envfile "$CADDY_DIR/caddy.env" >/dev/null 2>&1 || {
      echo "✖ Caddy 設定驗證失敗：$CADDY_BIN validate --config $CADDY_DIR/Caddyfile --adapter caddyfile --envfile $CADDY_DIR/caddy.env" >&2
      exit 1
    }
    launchctl kickstart -k "gui/$(id -u)/$CADDY_LABEL"
    echo "✔ Caddy 設定已更新並重啟"
  else
    echo "✔ Caddy 設定未變動"
  fi
}

cd "$PROD_DIR"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "✖ $PROD_DIR 有未 commit 的修改，正式環境不應直接改程式；請先處理再部署。" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi

git fetch --quiet origin
current="$(git rev-parse --short HEAD)"
target="$(git rev-parse --short "$TARGET")"
if [[ "$current" == "$target" ]]; then
  echo "已是最新（$current），不需部署。"
  if $apply; then sync_caddy; fi
  exit 0
fi

echo "正式環境 $current → $TARGET $target"
git log --oneline --first-parent "HEAD..$TARGET" | sed 's/^/  /'
migrations="$(git diff --name-only "HEAD..$TARGET" -- 'apps/api/drizzle/*.sql')"
if [[ -n "$migrations" ]]; then
  echo "包含 DB migration："
  echo "$migrations" | sed 's/^/  /'
fi

if ! $apply; then
  echo
  echo "（預覽模式，未做任何變更；確認後加 --apply 執行）"
  exit 0
fi

# 1. 備份 DB（migration 失敗時可還原）
mkdir -p "$BACKUP_DIR"
database_url="$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2-)"
backup="$BACKUP_DIR/hpe-$(date +%Y%m%d-%H%M%S)-$current.dump"
"$PG_DUMP" --format=custom --file="$backup" "$database_url"
echo "✔ DB 備份：$backup"

# 2. 更新程式（只允許 fast-forward）
git merge --ff-only --quiet "$TARGET"

# 3. 安裝、建置、migration（前端也在這裡依 .env 建置，由 Caddy 直接提供）
export CI=true # pnpm 重建 node_modules 時不跳確認
pnpm install --frozen-lockfile
pnpm build
pnpm db:migrate

# 4. 移除只在建置時用到的套件（wrangler、playwright、vite…），節省磁碟。
#    執行期靠 tsx 啟動，必須已列在 api/content 的 dependencies 才能移除 devDependencies。
if node -e 'for (const p of ["apps/api", "apps/content"]) if (!require(`./${p}/package.json`).dependencies?.tsx) process.exit(1)'; then
  pnpm install --frozen-lockfile --prod
  # install --prod 只解除連結，檔案仍留在 node_modules/.pnpm；prune 才會真的刪掉
  pnpm prune --prod
else
  echo "（保留 devDependencies：tsx 尚未列為 api/content 的執行期相依）"
fi

# 5. 重啟後端
for label in "${LABELS[@]}"; do
  launchctl kickstart -k "gui/$(id -u)/$label"
done

# 6. 前端安全標頭與 Caddyfile
sync_caddy

# 7. 健康檢查
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    echo "✔ API 健康檢查通過（$HEALTH_URL）"
    break
  fi
  sleep 2
done
curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null || {
  echo "✖ API 健康檢查失敗。回滾：git -C $PROD_DIR reset --hard $current，重新執行 pnpm install && pnpm build，並用 pg_restore 還原 $backup" >&2
  exit 1
}

echo "✔ 已部署 $(git rev-parse --short HEAD)"
