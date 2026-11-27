#!/usr/bin/env bash
# deploy_pages.sh —— b-proxy 的 Cloudflare Pages（高级模式 _worker.js）部署脚本
#
# 用途：在 *.workers.dev 被 SNI 级阻断、且没有自有域名的环境下，
#       用同一份 src/index.js 拿到一个可用门牌 <project>.pages.dev。
#       零代码改动：Pages 高级模式同样支持 module syntax
#       `export default { async fetch(request, env, ctx) {} }`。
#
# 用法：
#   CF_ACCOUNT_ID='25b0...' \
#   CF_API_TOKEN_FILE=/root/.secrets/cf_token \
#   GATE_KV_ID='0daa3c2658ae4b99baf9e4bed0c93458' \
#   UPSTREAM_BASE='https://a.example.com/v1' \
#   UPSTREAM_KEY_FILE=/root/.secrets/upstream_key \
#   GATE_TOKEN_FILE=/root/.secrets/bproxy_gate_token \
#   ADMIN_TOKEN_FILE=/root/.secrets/bproxy_admin_token \
#   ./scripts/deploy_pages.sh
#
# 变量：
#   CF_ACCOUNT_ID       必填
#   CF_API_TOKEN        或 CF_API_TOKEN_FILE（二选一，优先 FILE）
#   CF_PAGES_PROJECT    默认 lemeng-proxy
#   CF_PAGES_BRANCH     默认 main
#   CF_COMPAT_DATE      默认 2025-11-01
#   GATE_KV_ID          可选；给了才会下发 KV 绑定
#   UPSTREAM_BASE       可选；纯文本变量
#   UPSTREAM_KEY        或 UPSTREAM_KEY_FILE；secret_text
#   GATE_TOKEN          或 GATE_TOKEN_FILE；secret_text
#   ADMIN_TOKEN         或 ADMIN_TOKEN_FILE；secret_text
#   SKIP_CONFIG=1       跳过 deployment_configs 下发（只部署代码）
#   WRANGLER_BIN        指定已有 wrangler 可执行文件；未给则自动装到 .wrangler_cli/
#   SKIP_INSTALL=1      禁止自动 npm install
#
# 输出纪律：只打印 HTTP 状态、success/errors、项目名、门牌与部署 URL，
#           绝不打印任何密钥明文。

set -u

die() { echo "错误: $*" >&2; exit 2; }
say() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }

# ---------- 参数归一 ----------
[ -n "${CF_ACCOUNT_ID:-}" ] || die "必须设置 CF_ACCOUNT_ID"

if [ -n "${CF_API_TOKEN_FILE:-}" ]; then
  [ -r "$CF_API_TOKEN_FILE" ] || die "读不到 CF_API_TOKEN_FILE: $CF_API_TOKEN_FILE"
  CF_API_TOKEN=$(cat "$CF_API_TOKEN_FILE")
fi
[ -n "${CF_API_TOKEN:-}" ] || die "CF_API_TOKEN 或 CF_API_TOKEN_FILE 必须有一个"

read_file_env() {  # $1=直值 $2=FILE 路径 -> stdout
  if [ -n "$2" ] && [ -r "$2" ]; then cat "$2"; else printf '%s' "$1"; fi
}

UPSTREAM_BASE="${UPSTREAM_BASE:-}"
UPSTREAM_KEY=$(read_file_env "${UPSTREAM_KEY:-}" "${UPSTREAM_KEY_FILE:-}")
GATE_TOKEN=$(read_file_env "${GATE_TOKEN:-}" "${GATE_TOKEN_FILE:-}")
ADMIN_TOKEN=$(read_file_env "${ADMIN_TOKEN:-}" "${ADMIN_TOKEN_FILE:-}")

PROJECT="${CF_PAGES_PROJECT:-lemeng-proxy}"
BRANCH="${CF_PAGES_BRANCH:-main}"
COMPAT="${CF_COMPAT_DATE:-2025-11-01}"
GATE_KV_ID="${GATE_KV_ID:-}"

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC="$ROOT/src/index.js"
OUT="$ROOT/dist_pages"
[ -r "$SRC" ] || die "读不到源码: $SRC"

# ---------- 1. 准备 _worker.js ----------
say "1/4 准备 dist_pages/_worker.js"
mkdir -p "$OUT"
cp "$SRC" "$OUT/_worker.js"
echo "  源码: $SRC ($(wc -l < "$SRC") 行) -> $OUT/_worker.js"

# ---------- 2. 下发 Pages deployment_configs ----------
if [ "${SKIP_CONFIG:-0}" = "1" ]; then
  echo "  已按 SKIP_CONFIG=1 跳过配置下发"
else
  say "2/4 下发 deployment_configs（production + preview）"
  CF_ACCOUNT_ID="$CF_ACCOUNT_ID" \
  CF_API_TOKEN="$CF_API_TOKEN" \
  CF_PAGES_PROJECT="$PROJECT" \
  CF_COMPAT_DATE="$COMPAT" \
  GATE_KV_ID="$GATE_KV_ID" \
  UPSTREAM_BASE="$UPSTREAM_BASE" \
  UPSTREAM_KEY="$UPSTREAM_KEY" \
  GATE_TOKEN="$GATE_TOKEN" \
  ADMIN_TOKEN="$ADMIN_TOKEN" \
  python3 - <<'PY'
import json, os, sys, urllib.request, urllib.error

aid  = os.environ["CF_ACCOUNT_ID"]
tok  = os.environ["CF_API_TOKEN"]
proj = os.environ["CF_PAGES_PROJECT"]

env_vars = {}
if os.environ.get("UPSTREAM_BASE"):
    env_vars["UPSTREAM_BASE"] = {"type": "plain_text", "value": os.environ["UPSTREAM_BASE"]}
for k in ("UPSTREAM_KEY", "GATE_TOKEN", "ADMIN_TOKEN"):
    v = os.environ.get(k, "")
    if v:
        env_vars[k] = {"type": "secret_text", "value": v}

block = {"compatibility_date": os.environ.get("CF_COMPAT_DATE") or "2025-11-01"}
kv = os.environ.get("GATE_KV_ID", "")
if kv:
    block["kv_namespaces"] = {"GATE_KV": {"namespace_id": kv}}
if env_vars:
    block["env_vars"] = env_vars

body = json.dumps({"deployment_configs": {"production": block, "preview": block}}).encode()
req = urllib.request.Request(
    f"https://api.cloudflare.com/client/v4/accounts/{aid}/pages/projects/{proj}",
    data=body, method="PATCH",
    headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"},
)
try:
    with urllib.request.urlopen(req, timeout=60) as r:
        code, raw = r.status, r.read().decode()
except urllib.error.HTTPError as e:
    code, raw = e.code, e.read().decode()
except Exception as e:
    print(f"  patch_http=ERR {type(e).__name__}: {e}")
    sys.exit(1)

print(f"  patch_http={code}")
try:
    j = json.loads(raw)
except Exception:
    print("  返回非 JSON:", raw[:300]); sys.exit(1)
print(f"  success={j.get('success')} errors={j.get('errors')}")
res = (j.get("result") or {})
print(f"  subdomain={res.get('subdomain')}")
dc = res.get("deployment_configs") or {}
for scope in ("production", "preview"):
    b = dc.get(scope) or {}
    print(f"  [{scope}] kv={list((b.get('kv_namespaces') or {}).keys())} env={sorted((b.get('env_vars') or {}).keys())}")
if not j.get("success"):
    sys.exit(1)
PY
  rc=$?
  [ $rc -eq 0 ] || die "配置下发失败（见上）"
fi

# ---------- 3. 找 wrangler ----------
say "3/4 准备 wrangler"
WRANGLER="${WRANGLER_BIN:-$ROOT/.wrangler_cli/node_modules/.bin/wrangler}"
if [ ! -x "$WRANGLER" ]; then
  [ "${SKIP_INSTALL:-0}" = "1" ] && die "未找到 wrangler 且 SKIP_INSTALL=1"
  echo "  本地未装，安装到 $ROOT/.wrangler_cli（registry 慢，可能数分钟）"
  mkdir -p "$ROOT/.wrangler_cli"
  ( cd "$ROOT/.wrangler_cli" && npm i wrangler@3 --no-audit --no-fund ) || die "npm install 失败"
fi
echo "  wrangler: $WRANGLER"
"$WRANGLER" --version | tail -1

# ---------- 4. 部署 ----------
say "4/4 pages deploy"
CLOUDFLARE_API_TOKEN="$CF_API_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT_ID" \
  "$WRANGLER" pages deploy "$OUT" \
    --project-name="$PROJECT" \
    --branch="$BRANCH" \
    --commit-dirty=true 2>&1 | tail -25

echo
echo "门牌（production）: https://$PROJECT.pages.dev"
echo "回归验收: ./verify.sh https://$PROJECT.pages.dev <GATE_TOKEN> [MODEL_ID]"