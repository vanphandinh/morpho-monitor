#!/bin/sh
set -eu

ENV_FILE=${1:-./.env}
REMOVE_LEGACY=0
if [ "${2:-}" = "--remove-legacy" ]; then REMOVE_LEGACY=1; fi

[ -f "$ENV_FILE" ] || { echo "thiếu file env: $ENV_FILE" >&2; exit 1; }
umask 077

new=$(grep -m1 '^INTERNAL_AUTH_SECRET=' "$ENV_FILE" | cut -d= -f2- || true)
old=$(grep -m1 '^WEBAPP_PASSWORD=' "$ENV_FILE" | cut -d= -f2- || true)
# Dòng WEBAPP_PASSWORD= rỗng vẫn là một tên key mà resolver sẽ thấy; coi giá trị
# là "absent" nhưng vẫn nhớ sự tồn tại để --remove-legacy xóa được nó.
legacy_present=0
if grep -q '^WEBAPP_PASSWORD=' "$ENV_FILE"; then legacy_present=1; fi

if [ -z "$new" ] && [ -z "$old" ]; then
  echo "chưa set INTERNAL_AUTH_SECRET hoặc WEBAPP_PASSWORD" >&2
  exit 1
fi
if [ -n "$new" ] && [ -n "$old" ] && [ "$new" != "$old" ]; then
  echo "INTERNAL_AUTH_SECRET và WEBAPP_PASSWORD khác nhau; sửa tay" >&2
  exit 1
fi

if [ -z "$new" ]; then
  printf '\nINTERNAL_AUTH_SECRET=%s\n' "$old" >> "$ENV_FILE"
  echo "đã thêm INTERNAL_AUTH_SECRET (không in giá trị)"
fi

if [ "$REMOVE_LEGACY" = "1" ] && [ "$legacy_present" = "1" ]; then
  sed -i.bak '/^WEBAPP_PASSWORD=/d' "$ENV_FILE"
  echo "đã xóa WEBAPP_PASSWORD deprecated (backup: $ENV_FILE.bak)"
fi

echo "ok"
