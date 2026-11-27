#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# ============================================================================
# WARNING / 未跑通，勿用于生产
# ----------------------------------------------------------------------------
# 本脚本是「纯 REST 直传 Cloudflare Pages」的实验记录，结果是：
#   HTTP 200 success=True + latest_stage.status=success，但部署里没有任何文件
#   （部署详情 files 回传 {"files": ""}），线上 /__ping 返回 404。
# 也就是说它会静默部署出一个空站，并把 production 别名指过去，直接把服务下线。
#
# 正确做法见 README 15.5.4：用 wrangler CLI
#   mkdir -p dist_pages && cp src/index.js dist_pages/_worker.js
#   CLOUDFLARE_API_TOKEN="$(cat /root/.secrets/cf_token)" \
#   CLOUDFLARE_ACCOUNT_ID=<aid> \
#     /root/wrcli/node_modules/.bin/wrangler pages deploy dist_pages \
#     --project-name=lemeng-proxy --branch=main --commit-dirty=true
# 然后用 /__ping 200 验收，不要看 API 的 success 字段。
# ============================================================================
"""deploy_pages_rest.py —— 纯 REST 向 Cloudflare Pages 直传部署 b-proxy

用法：
  CF_ACCOUNT_ID=25b008... \
  CF_API_TOKEN_FILE=/root/.secrets/cf_token \
  CF_PAGES_PROJECT=lemeng-proxy \
  CF_PAGES_BRANCH=main \
  python3 scripts/deploy_pages_rest.py

可选环境变量：
  CF_API_TOKEN        直接给出 token（优先级低于 *_FILE 时为 *_FILE）
  CF_DIR              产物目录，默认 <repo>/dist_pages
  SKIP_SYNC=1         不重新把 src/index.js 拷贝成 dist_pages/_worker.js
  CF_PAGES_COMMIT     提交消息，默认 rest-upload-<时间戳>

纪律：不打印任何密钥。
"""

import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

API = "https://api.cloudflare.com/client/v4"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src", "index.js")
OUT = os.environ.get("CF_DIR") or os.path.join(ROOT, "dist_pages")

PROJECT = os.environ.get("CF_PAGES_PROJECT", "lemeng-proxy")
BRANCH = os.environ.get("CF_PAGES_BRANCH", "main")
COMMIT = os.environ.get("CF_PAGES_COMMIT") or ("rest-upload-%d" % int(time.time()))


def read_var(name):
    """*_FILE 优先，其次直值。"""
    p = os.environ.get(name + "_FILE")
    if p:
        with open(p, encoding="utf-8") as f:
            return f.read().strip()
    return (os.environ.get(name) or "").strip()


AID = read_var("CF_ACCOUNT_ID")
TOK = read_var("CF_API_TOKEN")
if not AID:
    print("缺少 CF_ACCOUNT_ID（或 CF_ACCOUNT_ID_FILE）")
    sys.exit(2)
if not TOK:
    print("缺少 CF_API_TOKEN（或 CF_API_TOKEN_FILE）")
    sys.exit(2)

# 1) sync 源码 -> 产物
if os.environ.get("SKIP_SYNC") != "1":
    if not os.path.isfile(SRC):
        print("找不到源码 %s" % SRC)
        sys.exit(2)
    os.makedirs(OUT, exist_ok=True)
    with open(SRC, "rb") as f:
        data = f.read()
    with open(os.path.join(OUT, "_worker.js"), "wb") as f:
        f.write(data)
    print("sync: src/index.js -> dist_pages/_worker.js (%d bytes)" % len(data))

# 2) 收集文件 + sha256
files = {}
for dirpath, _d, filenames in os.walk(OUT):
    for fn in filenames:
        full = os.path.join(dirpath, fn)
        rel = os.path.relpath(full, OUT).replace(os.sep, "/")
        with open(full, "rb") as f:
            blob = f.read()
        files[rel] = (hashlib.sha256(blob).hexdigest(), blob)

if not files:
    print("dist_pages 为空")
    sys.exit(2)

print("files: %d -> %s" % (len(files), ", ".join("%s(%s)" % (r, h[:8]) for r, (h, _b) in files.items())))

# 3) 组 payload：以纯 bytes 手工拼 multipart，避免 urllib 重新编码
boundary = "----bproxy" + uuid.uuid4().hex

manifest = {"files": {("/" + rel.lstrip("/")): {"hash": h, "size": len(blob)} for rel, (h, blob) in files.items()}}
manifest_bytes = json.dumps(manifest, separators=(",", ":")).encode("utf-8")

parts = []

# 3.1 manifest 段：name="manifest"，无 filename
parts.append(
    ("--%s\r\n" % boundary).encode()
    + b'Content-Disposition: form-data; name="manifest"\r\n'
    + b"Content-Type: application/json\r\n\r\n"
    + manifest_bytes
    + b"\r\n"
)

# 3.2 每个文件一段：name/filename 均为 hash
for rel, (h, blob) in files.items():
    parts.append(
        ("--%s\r\n" % boundary).encode()
        + (
            'Content-Disposition: form-data; name="%s"; filename="%s"\r\n'
            % (h, h)
        ).encode()
        + b"Content-Type: application/javascript+module\r\n\r\n"
        + blob
        + b"\r\n"
    )

parts.append(("--%s--\r\n" % boundary).encode())
body = b"".join(parts)

# 4) POST 部署
url = "%s/accounts/%s/pages/projects/%s/deployments?branch=%s" % (API, AID, PROJECT, BRANCH)
req = urllib.request.Request(
    url,
    data=body,
    method="POST",
    headers={
        "Authorization": "Bearer " + TOK,
        "Content-Type": "multipart/form-data; boundary=%s" % boundary,
    },
)
print("manifest = %s" % json.dumps(manifest)[:300])
print("POST %s" % url)
code, raw = 0, ""
try:
    with urllib.request.urlopen(req, timeout=180) as r:
        code, raw = r.status, r.read().decode("utf-8", "replace")
except urllib.error.HTTPError as e:
    code, raw = e.code, e.read().decode("utf-8", "replace")
except Exception as e:
    print("EXC %s: %s" % (type(e).__name__, e))
    sys.exit(2)

print("HTTP %d" % code)
try:
    j = json.loads(raw)
except Exception:
    print(raw[:800])
    sys.exit(1)

print("success = %s" % j.get("success"))
for e in (j.get("errors") or [])[:6]:
    print("  ERR %s %s" % (e.get("code"), e.get("message")))
res = j.get("result") or {}
if isinstance(res, dict):
    for k in ("id", "url", "environment", "created_on"):
        if k in res:
            print("  %s = %s" % (k, res[k]))
    stg = res.get("latest_stage") or {}
    if stg:
        print("  latest_stage.status = %s" % (stg.get("status") or stg.get("name")))
print("门牌: https://%s.pages.dev" % PROJECT)

sys.exit(0 if (code in (200, 201) and j.get("success")) else 1)
