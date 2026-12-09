#!/usr/bin/env bash
# 備份前的設定檢查。在 backup.yml 的第一次 psql 之前執行。
# 為什麼需要:BACKUP_DB_URL 沒設(空字串)時 psql 會去連本機 socket,訊息是 "No such file or directory"、退出碼 2,看不出是 secret 沒設;
# 把手冊的範本原樣貼進去(含 <region>、aws-N)則是 "could not translate host name"。這支腳本把這些常見錯誤講白,而且一次列出全部。
# 只用環境變數(BACKUP_DB_URL、BACKUP_AGE_RECIPIENT)。絕不印出它們的值(連線字串含密碼;誤填成私鑰時也不洩漏)。
# 退出碼:0 合格;2 有設定問題。
set -uo pipefail

errors=0
fail() { echo "::error::preflight: $1" >&2; echo "preflight: $1" >&2; errors=$((errors + 1)); }

url="${BACKUP_DB_URL:-}"
trimmed="${url//[[:space:]]/}"
if [ -z "$trimmed" ]; then
  fail "BACKUP_DB_URL 沒設或是空的。請到 Settings → Secrets and variables → Actions → Secrets 分頁(Repository secrets,不是 Variables、不是 Environment secrets)新增,值是 Supabase 的 Session pooler 連線字串。"
elif [ "$trimmed" != "$url" ]; then
  fail "BACKUP_DB_URL 含空白或換行(多半是貼上時帶入了前後的空白)。請重新貼上,前後不要有空白或換行。"
elif [[ "$url" == *"<"* || "$url" == *">"* || "$url" == *"[YOUR-PASSWORD]"* || "$url" =~ aws-N- ]]; then
  fail "BACKUP_DB_URL 還是手冊的範本(含 <...> 佔位符、[YOUR-PASSWORD] 或 aws-N)。請改貼 Dashboard → Connect → Session pooler 顯示的真實字串,並把使用者名稱改成 kb_backup.<專案代碼>、密碼換成 kb_backup 的真實密碼。"
elif [[ ! "$url" =~ ^postgres(ql)?:// ]]; then
  fail "BACKUP_DB_URL 必須以 postgresql:// 或 postgres:// 開頭。"
elif [[ "$url" =~ @db\.[a-z0-9]+\.supabase\.co ]]; then
  fail "BACKUP_DB_URL 是直連主機(db.<專案代碼>.supabase.co,只有 IPv6,GitHub 執行器連不上)。請改用 Session pooler 字串(aws-<數字>-<區域>.pooler.supabase.com:5432)。"
fi

recipient="${BACKUP_AGE_RECIPIENT:-}"
if [ -z "${recipient//[[:space:]]/}" ]; then
  fail "BACKUP_AGE_RECIPIENT 沒設或是空的。請到 Settings → Secrets and variables → Actions → Variables 分頁新增(是 Variables,不是 Secrets),值是 age 公鑰(age1 開頭)。"
elif [[ ! "$recipient" =~ ^age1[a-z0-9]{50,}$ ]]; then
  fail "BACKUP_AGE_RECIPIENT 不是 age 公鑰(應為 age1 開頭的小寫英數字,沒有空白或引號)。誤貼成私鑰(AGE-SECRET-KEY-…)的話,請立刻重新產生金鑰。"
fi

[ "$errors" -eq 0 ] || exit 2
echo "preflight: 設定值檢查通過(未印出任何值)"
