#!/usr/bin/env bash
# 把 Mac mini 上的正式環境（預設 ~/hpe-prod）更新到 origin/main，並重啟後端。
# 正式環境只透過本腳本更新，不在 ~/hpe-prod 直接改程式。
#
#   scripts/deploy-macmini.sh             只列出待部署的 commit 與 migration，不做任何變更
#   scripts/deploy-macmini.sh --apply     實際部署：備份 DB → 更新程式 → install/build → migrate → 重啟 → 健康檢查
#   scripts/deploy-macmini.sh --apply --web   另外部署前端到 Cloudflare Pages（需已 wrangler login）
#
# 可用 HPE_PROD_DIR 覆寫正式環境目錄。
set -euo pipefail

PROD_DIR="${HPE_PROD_DIR:-$HOME/hpe-prod}"
TARGET="origin/main"
LABELS=(com.nail-it-tech.hpe.api com.nail-it-tech.hpe.content)
HEALTH_URL="http://127.0.0.1:5175/healthz"
PG_DUMP="/opt/homebrew/opt/postgresql@17/bin/pg_dump"
BACKUP_DIR="$PROD_DIR/.data/backups"

apply=false
web=false
for arg in "$@"; do
  case "$arg" in
    --apply) apply=true ;;
    --web) web=true ;;
    *) echo "unknown option: $arg" >&2; exit 64 ;;
  esac
done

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
  echo "已是最新（$current），不需部署後端。"
  if $web && $apply; then pnpm deploy:web; fi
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

# 3. 安裝、建置、migration
pnpm install --frozen-lockfile
pnpm build
pnpm db:migrate

# 4. 重啟後端
for label in "${LABELS[@]}"; do
  launchctl kickstart -k "gui/$(id -u)/$label"
done

# 5. 健康檢查
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    echo "✔ API 健康檢查通過（$HEALTH_URL）"
    break
  fi
  sleep 2
done
curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null || {
  echo "✖ API 健康檢查失敗。回滾：git -C $PROD_DIR reset --hard $current，並用 pg_restore 還原 $backup" >&2
  exit 1
}

# 6. 前端（選用）
if $web; then
  pnpm deploy:web
fi

echo "✔ 已部署 $(git rev-parse --short HEAD)"
