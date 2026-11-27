#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""通过 Cloudflare Workers REST API 直接上传 b-proxy（免 wrangler / 免 npm）。

动机：本机 npm registry 单次请求约 20 秒，装 wrangler 不可控。
本脚本只用标准库，一条 PUT 完成「上传代码 + 绑定变量 + 绑定 KV」。

用法：
  CF_ACCOUNT_ID=xxx GATE_KV_ID=yyy \\
  UPSTREAM_BASE='https://a.example.com/v1' \\
  UPSTREAM_KEY='sk-真实密钥' \\
  GATE_TOKEN='门禁串' ADMIN_TOKEN='管理串' \\
  python3 scripts/deploy.py

也可把值放文件里（推荐，避免进 shell 历史）：
  UPSTREAM_KEY_FILE=/root/.secrets/upstream_key

安全约定：不打印任何密钥明文，只输出是否已设置与 HTTP 状态码。
"""
import json
import os
import sys
import urllib.error
import urllib.request
import uuid

API = "https://api.cloudflare.com/client/v4"


def env_any(name, file_env=None, default=""):
    """先读环境变量，再读 *_FILE 指向的文件，都没有则用默认值。"""
    v = os.environ.get(name)
    if v:
        return v.strip()
    if file_env:
        p = os.environ.get(file_env)
        if p and os.path.exists(p):
            with open(p, "r", encoding="utf-8") as f:
                return f.read().strip()
    return default


REQUIRED = ["CF_ACCOUNT_ID", "CF_API_TOKEN"]
missing = [k for k in REQUIRED if not env_any(k, k + "_FILE")]
if missing:
    print("缺少必需参数: " + ", ".join(missing))
    print("提示：可传环境变量，或用 CF_ACCOUNT_ID_FILE / CF_API_TOKEN_FILE 指向文件")
    sys.exit(2)

AID = env_any("CF_ACCOUNT_ID", "CF_ACCOUNT_ID_FILE")
TOKEN = env_any("CF_API_TOKEN", "CF_API_TOKEN_FILE")
KV_ID = env_any("GATE_KV_ID", "GATE_KV_ID_FILE")
SCRIPT = env_any("CF_SCRIPT", None, "b-proxy")

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CODE_PATH = env_any("CF_CODE", None, os.path.join(ROOT, "src", "index.js"))

UPSTREAM_BASE = env_any("UPSTREAM_BASE", "UPSTREAM_BASE_FILE").rstrip("/")
UPSTREAM_KEY = env_any("UPSTREAM_KEY", "UPSTREAM_KEY_FILE")
GATE = env_any("GATE_TOKEN", "GATE_TOKEN_FILE")
ADMIN = env_any("ADMIN_TOKEN", "ADMIN_TOKEN_FILE")

if not UPSTREAM_BASE or not UPSTREAM_BASE.startswith("http"):
    print("UPSTREAM_BASE 未设置或不是 http(s) 地址：" + repr(UPSTREAM_BASE))
    sys.exit(2)
if not UPSTREAM_KEY:
    print("UPSTREAM_KEY 未设置（上游真密钥）")
    sys.exit(2)

with open(CODE_PATH, "rb") as f:
    code = f.read()

bindings = [
    {"type": "plain_text", "name": "UPSTREAM_BASE", "text": UPSTREAM_BASE},
    {"type": "secret_text", "name": "UPSTREAM_KEY", "text": UPSTREAM_KEY},
]
if GATE:
    bindings.append({"type": "secret_text", "name": "GATE_TOKEN", "text": GATE})
if ADMIN:
    bindings.append({"type": "secret_text", "name": "ADMIN_TOKEN", "text": ADMIN})
if KV_ID:
    bindings.append({"type": "kv_namespace", "name": "GATE_KV", "namespace_id": KV_ID})

metadata = {
    "main_module": "index.js",
    "compatibility_date": env_any("CF_COMPAT_DATE", None, "2025-11-01"),
    "observability": {"enabled": True, "head_sampling_rate": 1},
    "bindings": bindings,
}

boundary = "----bproxy" + uuid.uuid4().hex
body = b"".join([
    (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="metadata"\r\n'
        "Content-Type: application/json\r\n\r\n"
        + json.dumps(metadata)
        + "\r\n"
    ).encode(),
    (
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="index.js"; filename="index.js"\r\n'
        "Content-Type: application/javascript+module\r\n\r\n"
    ).encode(),
    code,
    f"\r\n--{boundary}--\r\n".encode(),
])

url = f"{API}/accounts/{AID}/workers/scripts/{SCRIPT}"
req = urllib.request.Request(
    url,
    data=body,
    method="PUT",
    headers={
        "Authorization": f"Bearer {TOKEN}",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
    },
)

print(f"PUT {url}")
print(f"  script          = {SCRIPT}")
print(f"  code_bytes      = {len(code)}")
print(f"  upstream_base   = {UPSTREAM_BASE}")
print(f"  bindings        = {', '.join(b['name'] for b in bindings)}")
print(f"  upstream_key    = {'set' if UPSTREAM_KEY else 'MISSING'}")
print(f"  gate_token      = {'set' if GATE else 'MISSING'}")
print(f"  admin_token     = {'set' if ADMIN else 'MISSING'}")
print(f"  kv_namespace    = {KV_ID or 'NOT BOUND'}")

raw = ""
try:
    with urllib.request.urlopen(req, timeout=180) as r:
        raw = r.read().decode("utf-8", "replace")
        print(f"HTTP {r.status}")
except urllib.error.HTTPError as e:
    raw = e.read().decode("utf-8", "replace")
    print(f"HTTP {e.code}")
except Exception as e:
    print(f"EXC {type(e).__name__}: {e}")
    sys.exit(2)

try:
    d = json.loads(raw)
    print("success =", d.get("success"))
    res = d.get("result")
    if isinstance(res, dict):
        for k in ("id", "etag", "created_on", "modified_on"):
            if k in res:
                print(f"  {k} = {res[k]}")
    for e in (d.get("errors") or [])[:5]:
        print("  ERR", e.get("code"), e.get("message"))
except Exception:
    print(raw[:800])

if os.environ.get("ENABLE_SUBDOMAIN", "1") == "1":
    url2 = f"{API}/accounts/{AID}/workers/scripts/{SCRIPT}/subdomain"
    req2 = urllib.request.Request(
        url2,
        data=json.dumps({"enabled": True}).encode(),
        method="POST",
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req2, timeout=60) as r:
            print(f"subdomain enable -> HTTP {r.status}")
    except urllib.error.HTTPError as e:
        print(f"subdomain enable -> HTTP {e.code} {e.read().decode('utf-8', 'replace')[:200]}")
    except Exception as e:
        print(f"subdomain enable -> EXC {type(e).__name__}: {e}")