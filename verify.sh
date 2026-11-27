#!/usr/bin/env bash
# b-proxy 五条验收脚本
# 用法：
#   ./verify.sh https://b.your-domain.com <GATE_TOKEN>
#   ./verify.sh https://b.your-domain.com <GATE_TOKEN> <MODEL_ID>
# Pages 高级模式（15.5）门牌同样可传，无需改任何逻辑：
#   ./verify.sh https://lemeng-proxy.pages.dev <GATE_TOKEN> <MODEL_ID>
set -u

BASE="${1:-}"
GATE="${2:-}"
MODEL="${3:-}"

if [ -z "$BASE" ] || [ -z "$GATE" ]; then
  echo "用法: $0 <B站地址> <GATE_TOKEN> [MODEL_ID]"
  exit 2
fi
BASE="${BASE%/}"

pass=0; fail=0
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()  { echo "  PASS  $*"; pass=$((pass+1)); }
no()  { echo "  FAIL  $*"; fail=$((fail+1)); }

say "1/5 探针 /__ping（不消耗上游额度）"
body=$(curl -sS --max-time 20 "$BASE/__ping")
echo "  $body"
case "$body" in
  *'"ok":true'*) ok "探针可达" ;;
  *) no "探针不可达" ;;
esac
case "$body" in
  *'"upstream_configured":true'*) ok "UPSTREAM_BASE 已注入" ;;
  *) no "UPSTREAM_BASE 缺失" ;;
esac
case "$body" in
  *'"upstream_key_configured":true'*) ok "UPSTREAM_KEY 已注入" ;;
  *) no "UPSTREAM_KEY 缺失" ;;
esac

say "2/5 无门禁应被拒（期望 401）"
code=$(curl -sS -o /tmp/v_deny.txt -w '%{http_code}' --max-time 20 "$BASE/v1/models")
echo "  HTTP $code  body=$(head -c 160 /tmp/v_deny.txt)"
[ "$code" = "401" ] && ok "无门禁正确拒绝" || no "无门禁未拒绝，门禁失效"

say "3/5 错误门禁应被拒（期望 401）"
code=$(curl -sS -o /tmp/v_bad.txt -w '%{http_code}' --max-time 20 \
  -H "Authorization: Bearer wrong_${RANDOM}${RANDOM}" "$BASE/v1/models")
echo "  HTTP $code"
[ "$code" = "401" ] && ok "错误门禁正确拒绝" || no "错误门禁未被拒"

say "4/5 正确门禁 + 非流式请求（期望 200 且 body 含 id/object）"
code=$(curl -sS -o /tmp/v_ok.txt -w '%{http_code}' --max-time 120 \
  -H "Authorization: Bearer $GATE" \
  -H 'content-type: application/json' \
  "$BASE/v1/models")
echo "  HTTP $code"
head -c 400 /tmp/v_ok.txt; echo
[ "$code" = "200" ] && ok "门禁通过并拿到上游响应" || no "门禁通过但上游异常"

say "5/5 流式必须边收边发（核心判据）"
if [ -z "$MODEL" ]; then
  echo "  SKIP  未提供 MODEL_ID，第 5 条需要真实模型才能验"
  echo "        补跑：$0 $BASE \$GATE <MODEL_ID>"
else
  echo "  观察方式：下面文字应逐行逐步刷出，而不是静默几十秒后一次性全出"
  echo "  ---"
  start=$(date +%s)
  curl -sS -N --max-time 180 \
    -H "Authorization: Bearer $GATE" \
    -H 'content-type: application/json' \
    -X POST "$BASE/v1/chat/completions" \
    -d "{\"model\":\"$MODEL\",\"stream\":true,\"max_tokens\":120,\"messages\":[{\"role\":\"user\",\"content\":\"从1数到30，每个数字之间用空格\"}]}" \
    | while IFS= read -r line; do
        [ -z "$line" ] && continue
        printf '%s  %s\n' "$(date +%S)" "$line"
      done
  echo "  ---"
  end=$(date +%s)
  echo "  总耗时 $((end-start))s"
  echo "  判读：若上面每一行前缀的秒数几乎相同（全都挤在最后一秒），说明被攒包，"
  echo "        回去查响应头是否残留 content-length / content-encoding，或中间层开了缓冲。"
fi

say "汇总"
echo "  PASS=$pass  FAIL=$fail"
[ "$fail" -eq 0 ] || exit 1