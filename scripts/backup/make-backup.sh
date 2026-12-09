#!/usr/bin/env bash
# 加密備份:pg_dump | age -r <公鑰> > 檔案.age。workflow(backup.yml)與測試(test/sql/restore.test.ts)共用這一支。
# 明文不落地:pg_dump 的輸出直接進 age 的標準輸入,磁碟上只有密文。
# 只用環境變數(BACKUP_DB_URL、BACKUP_AGE_RECIPIENT、BACKUP_MAX_MB);不 set -x、不印連線字串。
# 退出碼:0 成功;2 輸入 / 設定錯誤;3 備份失敗;4 備份大小不合格。
set -euo pipefail

die() { echo "make-backup: $1" >&2; exit "${2:-2}"; }

OUT="${1:-}"
[ -n "$OUT" ] || die "用法:make-backup.sh <輸出檔.age>"
[ -n "${BACKUP_DB_URL:-}" ] || die "缺少環境變數 BACKUP_DB_URL"
[ -n "${BACKUP_AGE_RECIPIENT:-}" ] || die "缺少環境變數 BACKUP_AGE_RECIPIENT"
# age 公鑰:bech32 小寫字母與數字(age1…)。格式不符就失敗,且訊息不回印該值(誤填成私鑰時不洩漏)。
[[ "$BACKUP_AGE_RECIPIENT" =~ ^age1[a-z0-9]{50,}$ ]] || die "BACKUP_AGE_RECIPIENT 不是 age 公鑰(應為 age1 開頭的小寫英數字)"

# 大小上限(MB):未設定或空字串 = 40(8 份 × 40 = 320 MB < GitHub 免費方案 artifact 的 500 MB)。只擋單份,不擋累積。
MAX_MB="${BACKUP_MAX_MB:-40}"
[[ "$MAX_MB" =~ ^[1-9][0-9]*$ ]] || die "BACKUP_MAX_MB 必須是正整數(MB)"
MIN_BYTES=1024 # 小於這個值的「備份」一定是壞的(空資料庫的 custom 格式標頭加 age 標頭也超過 1 KB)

# 連線字串以環境變數進來、以 --dbname 交給 pg_dump(實測 PGDATABASE 放 URI 不會被 pg_dump 展開)。
# 取捨:字串會出現在 pg_dump 程序的命令列。GitHub 執行器是單一工作的暫時性環境,且會在日誌遮蔽 secret;腳本本身不印它、不 set -x。
DB_URL="$BACKUP_DB_URL"
unset BACKUP_DB_URL

umask 077
PARTIAL="$OUT.partial"
trap 'rm -f "$PARTIAL"' EXIT

# 範圍:public 與 private(資料、權限、RLS 政策、函式)。不備份 auth 與 storage:擁有者帳號在 Dashboard 重建,附件走「匯出附件」。
# --no-owner:還原時不要求相同的擁有者角色。custom 格式:pg_restore 可挑選、可平行。
if ! pg_dump --dbname="$DB_URL" --format=custom --no-owner --schema=public --schema=private | age -r "$BACKUP_AGE_RECIPIENT" > "$PARTIAL"; then
  die "pg_dump 或 age 失敗(連線、角色權限或伺服器版本;詳見上方 pg_dump 的訊息)" 3
fi
SIZE=$(wc -c < "$PARTIAL")
if [ "$SIZE" -lt "$MIN_BYTES" ]; then
  die "備份只有 ${SIZE} 位元組,小得不合理(空備份?),已丟棄" 4
fi
if [ "$SIZE" -gt $((MAX_MB * 1024 * 1024)) ]; then
  die "備份 ${SIZE} 位元組超過 BACKUP_MAX_MB=${MAX_MB},已丟棄(調高上限前先確認 artifact 的 500 MB 額度)" 4
fi
mv "$PARTIAL" "$OUT"
