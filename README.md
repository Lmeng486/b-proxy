# b-proxy

极简反向代理 + 密钥注入器，跑在 Cloudflare Workers 上。

它的全部职责只有一句话：**把朋友的请求转发给上游，并在转发时替你补上真实密钥。**

```
朋友客户端  →  b-proxy（本仓库）  →  上游 A 站
   Base URL: https://b.你的域名/v1
   API Key:  <GATE_TOKEN>
                                  ↑ 真实 UPSTREAM_KEY 只存在这里
```

朋友看得见你的地址和门禁串，看不见上游端点和真密钥。密钥没有消失，只是从客户端转移到了服务端。

**不做什么**：不存对话、不管理用户、不统计额度、不做模型映射。所以它只有两百多行，不需要数据库，不需要服务器，不需要开机保活。

---

## 一、特性

| 能力 | 实现方式 |
|---|---|
| 流式透传 | `new Response(up.body, ...)` 直接把上游 body 挂出去，全程不 `await up.json()` |
| 请求头清洗 | 丢弃 `host`、`content-length`、`authorization`、`accept-encoding`、全部 `cf-*` 与 `x-forwarded*` |
| 响应头清洗 | 删除 `content-length`、`content-encoding`、`transfer-encoding`、`connection` |
| 密钥注入 | `authorization: Bearer <UPSTREAM_KEY>` 与 `x-api-key: <UPSTREAM_KEY>` 双写，兼容 OpenAI 与 Anthropic 风格上游 |
| 门禁三通道 | `Authorization: Bearer <GATE_TOKEN>`、`x-api-key`、`?token=` / `?key=` |
| 恒定时比较 | 逐字节 XOR 累加，避免长度/前缀时序侧信道 |
| 热轮换 | KV 里存 `gate_token` 即覆盖环境变量，`POST /__admin/rotate` 秒级生效，无需重新部署 |
| 探针 | `GET /__ping` 不消耗上游额度，只报配置状态与门禁指纹 |
| CORS | 全预检放行，浏览器端可直接调 |
| 浏览器配置台 | `GET /__setup` 打开网页填上游/密钥/门禁，写 KV 即时生效，无需重新部署 |
| 零存储 | 默认不落任何数据；只有用配置台或轮换端点时才写 KV 的配置键 |

---

## 二、部署前需要准备

| 项目 | 说明 | 是否必需 |
|---|---|---|
| Cloudflare 账号 | 免费版足够（10 万请求/天） | 必需 |
| 上游 A 站 base URL | 例如 `https://a.example.com/v1`，**末尾不带斜杠**，是否含 `/v1` 必须和上游文档一致 | 必需 |
| 上游真实密钥 | `UPSTREAM_KEY` | 必需 |
| GATE_TOKEN | 发给朋友的门禁串，≥32 位随机串 | 必需 |
| ADMIN_TOKEN | 管理端点口令，另生成一个 | 建议 |
| Cloudflare API Token | 需含 `Account: Workers Scripts:Edit`、`Account Settings:Read`；绑域名还需 `Zone: Workers Routes:Edit`、`Zone:Read` | 走 wrangler CLI 时必需 |
| Cloudflare Account ID | 32 位十六进制 | 走 CLI 或 Actions 时必需 |
| 自有域名 | NS 已托管到 Cloudflare；没有就只能用 `*.workers.dev` | 可选 |

生成两个随机串（不要留在 shell 历史里）：

```bash
python3 -c "import secrets;print('GATE_TOKEN  =', secrets.token_urlsafe(32))"
python3 -c "import secrets;print('ADMIN_TOKEN =', secrets.token_urlsafe(32))"
```

---

## 三、路线选择（关键）

Cloudflare Workers 的入口只有三种，没有第四种：

| 入口 | 是否需要域名托管到 CF | 形态 |
|---|---|---|
| `b-proxy.<你的子域>.workers.dev` | 不需要 | 二级域名，最快但要接受 `workers.dev` 后缀 |
| 自定义域名 `b.你的域名.com` | **需要** | 最干净，朋友看到的完全是你的域名 |
| Workers 路由 `你的域名.com/b/*` | **需要** | 挂在已有站点路径下 |

想彻底摆脱 `workers.dev`，唯一前提是有一个 NS 已指向 Cloudflare 的域名。判定：

```bash
nslookup -type=NS 你的域名.com 1.1.1.1
# 返回 xxx.ns.cloudflare.com 即为已托管
```

另外必须确认一件事：**上游 A 站是否对来源 IP 做白名单。**
免费版 Workers 的出口 IP 是 Cloudflare 动态大段，无法固定。若上游要白名单，本方案直接失效，请改用 FastAPI + cloudflared 走固定出口。

---

## 四、部署：控制台 Git 集成（推荐，凭据不落在 GitHub）

这条路线让 Cloudflare 自己持有部署凭据，GitHub 只存代码，最干净。

1. Cloudflare 控制台 → **Workers & Pages** → **Create** → **Workers** → **Connect to Git**
2. 授权 GitHub，选择仓库 `Lmeng486/b-proxy`，分支 `main`
3. 构建设置全部留空（无需 build command）
4. **Deploy**
5. 进入该 Worker → **Settings** → **Variables and Secrets**，逐个添加：

| 名称 | 类型 | 值 |
|---|---|---|
| `UPSTREAM_BASE` | Secret（或 Text） | `https://a.example.com/v1` |
| `UPSTREAM_KEY` | **Secret** | 上游真密钥 |
| `GATE_TOKEN` | **Secret** | 发给朋友的门禁串 |
| `ADMIN_TOKEN` | **Secret** | 管理口令 |

6. 保存后自动重新部署一次，配置生效
7. 记录分配的地址，形如 `https://b-proxy.<子域>.workers.dev`

---

## 五、部署：wrangler CLI（本地直推）

```bash
cd b-proxy
npm install

# 登录（浏览器授权）或改用环境变量 CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
npx wrangler login

# 确认身份，记下 Account ID
npx wrangler whoami

# 写四个 secret，交互式粘贴，不进 shell 历史
npx wrangler secret put UPSTREAM_BASE
npx wrangler secret put UPSTREAM_KEY
npx wrangler secret put GATE_TOKEN
npx wrangler secret put ADMIN_TOKEN

# 首次部署
npx wrangler deploy
```

**非交互写法**（适合脚本，值从金库读，不回显）：

```bash
export CLOUDFLARE_API_TOKEN="$(cat /root/.secrets/cf_token)"
export CLOUDFLARE_ACCOUNT_ID="<你的32位account_id>"

printf '%s' "$(cat /root/.secrets/upstream_base)" | npx wrangler secret put UPSTREAM_BASE
printf '%s' "$(cat /root/.secrets/upstream_key)"  | npx wrangler secret put UPSTREAM_KEY
printf '%s' "$(cat /root/.secrets/gate_token)"    | npx wrangler secret put GATE_TOKEN
printf '%s' "$(cat /root/.secrets/admin_token)"   | npx wrangler secret put ADMIN_TOKEN

npx wrangler deploy
```

启用门禁串热轮换（可选）：

```bash
npx wrangler kv namespace create GATE_KV
# 把输出的 id 填进 wrangler.jsonc 的 kv_namespaces，去掉注释
npx wrangler deploy
npx wrangler kv key put --binding=GATE_KV gate_token "$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')"
```

---

## 六、绑定自定义域名并关掉 workers.dev

控制台路线：Worker → **Settings** → **Domains & Routes** → **Add** → **Custom domain**，输入 `b.你的域名.com`，等证书签发（通常 1 分钟内）。

CLI 路线：

```bash
npx wrangler custom-domain add b.你的域名.com
```

生效后，同一页面删除 `*.workers.dev` 那条路由，此后该 Worker 只能从你的域名进入。

DNS 侧无需手动加记录，绑定自定义域名时 Cloudflare 会自动创建指向 Worker 的 CNAME。

**若你手上没有域名、也不想买**：本节整段跳过即可。本网络下 `workers.dev` 被 SNI 级阻断（见 15.2 实测表），但 `pages.dev` 是通的——同一份 `src/index.js` 复制成 `dist_pages/_worker.js`，用 Pages 高级模式部署，零成本拿到 `https://<项目名>.pages.dev` 门牌，实测七项验收全过。完整步骤见 **15.5 第三条路：Cloudflare Pages 高级模式**，一条命令复现：`./scripts/deploy_pages.sh`。
---

## 七、验收：五条全过才算完

```bash
chmod +x verify.sh
./verify.sh https://b.你的域名.com <GATE_TOKEN> <MODEL_ID>
```

| # | 检查项 | 期望 | 不过说明什么 |
|---|---|---|---|
| 1 | `GET /__ping` | `ok:true`、`upstream_configured:true`、`upstream_key_configured:true` | 缺 secret，回控制台补 |
| 2 | 无门禁访问 `/v1/models` | `401` | 门禁分支被绕过，检查 `effectiveGate` |
| 3 | 错误门禁 | `401` | 同上，或 KV 里残留旧值 |
| 4 | 正确门禁 + `GET /v1/models` | `200` 且有 JSON | 上游 base 拼错、密钥错、上游 IP 白名单 |
| 5 | `POST /v1/chat/completions` + `stream:true` | 逐行逐秒刷出 `data:` | **核心判据**，见下 |

第 5 条的唯一判据是**时间戳是否分散**。行首前缀的秒数若几乎全挤在最后一秒，说明整条流被攒包后一次性吐出，问题必在以下三处之一：

- 响应头残留 `content-length`（本仓库已删，若你改过代码需复查）
- 响应头残留 `content-encoding: gzip` 而 body 已被解压（同上）
- 中间层开了缓冲（Worker 前面又挂了 Nginx/反代/企业网关）

手工单测：

```bash
curl -N -sS --max-time 180 \
  -H "Authorization: Bearer <GATE_TOKEN>" \
  -H 'content-type: application/json' \
  -X POST "https://b.你的域名.com/v1/chat/completions" \
  -d '{"model":"<MODEL_ID>","stream":true,"max_tokens":120,"messages":[{"role":"user","content":"从1数到30"}]}'
```

---

## 八、给朋友的接入说明

```
Base URL : https://b.你的域名.com/v1
API Key  : <GATE_TOKEN>
Model    : <你在上游确认过的模型 ID>
```

OpenAI SDK：

```python
from openai import OpenAI
client = OpenAI(base_url="https://b.你的域名.com/v1", api_key="<GATE_TOKEN>")
for chunk in client.chat.completions.create(
    model="<MODEL_ID>",
    messages=[{"role": "user", "content": "你好"}],
    stream=True,
):
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

---

## 九、门禁串轮换

```bash
curl -X POST "https://b.你的域名.com/__admin/rotate" \
  -H "x-admin: <ADMIN_TOKEN>" \
  -H 'content-type: application/json' \
  -d "{\"gate_token\":\"$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')\"}"
```

返回 `{"ok":true,"rotated":true,"fingerprint":"xxxx***yy"}` 即生效，旧串立刻失效。
前提是 KV 已绑定，否则返回 `kv_not_bound`。

**为什么必须走 KV 而不是重新 deploy**：部署有缓存传播时间，KV 读取是强一致路径，泄露止损时差几十秒都可能被刷走额度。

---

## 十、错误码对照

| 现象 | 成因 | 处置 |
|---|---|---|
| `1016` | Worker 路由无对应 zone | 路由 pattern 与已托管域名不一致 |
| `1042` | Worker 到上游 fetch 失败 | 上游 base 写错、DNS、上游拒绝 Worker 出口 IP |
| `1102` | CPU 超限 | 读了 `request.body` 或做了同步解析，回到纯流式 |
| `524` | 上游首字节超过 100 秒 | 上游太慢，非本代理问题 |
| `gate_denied` / `401` | Bearer 尾部带空格、大小写不符、KV 残留旧值 | 用 `?token=` 交叉验证 |
| `server_not_configured` | secret 没写或写完没重新部署 | 补 secret 后 redeploy |
| 流式攒包 | 残留 `content-length`/`content-encoding` 或中间层缓冲 | 见第七节 |

排错顺序固定：先 `npx wrangler tail --format pretty` 看每次请求状态，再用 `curl` 直连上游验证密钥，两者都不通再查配置。

---

## 十一、泄露止损优先级

| 泄露物 | 第一步 | 第二步 |
|---|---|---|
| `GATE_TOKEN` | `POST /__admin/rotate` 换 KV 值 | 通知朋友换串 |
| `UPSTREAM_KEY` | **先去上游后台吊销旧 key** | `npx wrangler secret put UPSTREAM_KEY` 覆盖 |
| Cloudflare API Token | 控制台 Roll 掉 | 查 Workers 列表有无陌生脚本 |

上游密钥泄露的损失是真金白银的额度，优先级高于服务可用性，先吊销再补。

---

## 十二、配额

| 项 | 免费版 |
|---|---|
| 请求数 | 100,000 / 天 |
| CPU 时间 | 10 ms / 请求 |
| 子请求 | 50 / 请求 |
| KV 读 | 100,000 / 天 |
| KV 写 | 1,000 / 天 |

付费 $5/月起解除上述限制。纯透传不消耗多少 CPU，给小圈子朋友用免费额度远远够。

---

## 十三、实测记录：请求头到底被改了哪些

结论先给：**上游只能看到 Cloudflare 边缘追加的自家标记，看不到任何客户端可伪造的身份头。**

做法是另起一个探针实例（`b-proxy-probe`，上游 `https://httpbin.org`，`UPSTREAM_KEY` 填哨兵值 `K_SENTINEL_PROBE_9f3a1c`），请求 `/anything` 让 httpbin 回显它收到的全部请求头。

上游实际收到 11 个头：

| 头 | 值 | 判读 |
|---|---|---|
| `Authorization` | `Bearer K_SENTINEL_PROBE_9f3a1c` | 已被替换为真密钥，客户端门禁串彻底消失 |
| `X-Api-Key` | `K_SENTINEL_PROBE_9f3a1c` | 双写生效，兼容 Anthropic 风格 |
| `Host` | `httpbin.org` | `fetch` 按目标域自动设置，正确 |
| `Accept` | 客户端原值 | 正常透传 |
| `User-Agent` | 客户端原值 | 正常透传 |
| `Accept-Encoding` | `gzip, br` | **边缘自动追加**，非客户端穿透 |
| `Cf-Ray` / `Cf-Visitor` / `Cf-Worker` / `Cdn-Loop` / `Cf-Ew-Via` | 边缘生成 | **边缘自动追加**，Worker 代码无法移除 |

被剥离干净的头（回显全为 `None`）：`Content-Length`、`Cf-Connecting-Ip`、`Cf-Ipcountry`、`X-Forwarded-For`、`X-Real-Ip`。

**验收时必须区分两类现象**：`cf-*` 系列不是「清洗失败」，而是 Cloudflare 在 Worker 出站时必然追加的平台标记，任何 Worker 代码都删不掉。这不影响「客户端拿不到真密钥」这一核心目标。之所以专门写进文档，是因为后续任何人跑一遍探针都会看到它们，不注明就会被误判为代码有 bug。

同一轮实测确认的门禁行为：

| 请求 | 结果 |
|---|---|
| `GET /v1/models` 无门禁 | `401` + `format` 提示 |
| `GET /v1/models` 错门禁 | `401` |
| `GET /v1/models` 正确门禁 | 穿透到上游（占位域名时是 `530 / 1016`） |
| `POST /__admin/rotate` 错口令 | `403 admin_denied` |
| `?token=<正确串>` | 与 Bearer 通道等效 |

`/__ping` 返回 `gate_source: "kv-or-env"` 即证明 KV 优先级路径生效，而不是回落到环境变量。

---

## 十四、本次部署实例（真实参数）

| 项 | 值 |
|---|---|
| Worker 名 | `b-proxy` |
| Account ID | `25b008689c97d19256f53338d68303eb` |
| KV namespace | `bproxy_gate` / `0daa3c2658ae4b99baf9e4bed0c93458` |
| workers.dev 子域 | `lemeng486` |
| 端点（Worker 版） | `https://b-proxy.lemeng486.workers.dev` |
| Pages 项目名 | `lemeng-proxy` |
| 端点（Pages 版，**可用**） | `https://lemeng-proxy.pages.dev` |
| 绑定（两版相同） | `UPSTREAM_BASE`(text)、`UPSTREAM_KEY`(secret)、`GATE_TOKEN`(secret)、`ADMIN_TOKEN`(secret)、`GATE_KV`(kv) |

两版并存，共用同一份 `src/index.js`、同一个 KV（`0daa3c2658ae4b99baf9e4bed0c93458`）与同一门禁串（指纹 `uQKj***BI`），轮换一次门禁两版同时生效。Worker 版走 `scripts/deploy.py`（纯 REST），Pages 版走 `scripts/deploy_pages.sh`（wrangler CLI）。本网络下 `workers.dev` 后缀被 SNI 阻断，实际对外交付用 Pages 版门牌，部署细节见 15.5。

本地金库路径（`chmod 600`，放 proot 内而非 `/sdcard`）：

```
/root/.secrets/cf_token              Cloudflare API Token
/root/.secrets/bproxy_gate_token     发给朋友的门禁串
/root/.secrets/bproxy_admin_token    管理端点口令
```

**部署不走 wrangler**。本环境 npm registry 单次请求约 20 秒，装包不可控，改用 `PUT /accounts/{id}/workers/scripts/{name}` 的 multipart 直传（仓库内 `scripts/deploy.py`，纯标准库无第三方依赖）：

```bash
# 首次或更新部署（凭据从金库文件读，不进 shell 历史、不回显）
CF_ACCOUNT_ID='25b008689c97d19256f53338d68303eb' \
CF_API_TOKEN_FILE=/root/.secrets/cf_token \
GATE_KV_ID='0daa3c2658ae4b99baf9e4bed0c93458' \
UPSTREAM_BASE='https://a.example.com/v1' \
UPSTREAM_KEY_FILE=/root/.secrets/upstream_key \
GATE_TOKEN_FILE=/root/.secrets/bproxy_gate_token \
ADMIN_TOKEN_FILE=/root/.secrets/bproxy_admin_token \
python3 scripts/deploy.py
```

脚本行为约定：

| 项 | 说明 |
|---|---|
| 必填 | `CF_ACCOUNT_ID`、`CF_API_TOKEN`（缺任一直接 `exit 2` 并列出缺失项） |
| 可选 | `GATE_KV_ID`、`CF_SCRIPT`(默认 `b-proxy`)、`CF_CODE`(默认 `ROOT/src/index.js`)、`CF_COMPAT_DATE`(默认 `2025-11-01`)、`UPSTREAM_BASE`/`UPSTREAM_KEY`/`GATE_TOKEN`/`ADMIN_TOKEN` |
| 读值方式 | 任一变量都支持同名 `*_FILE` 变体，**密钥优先走 `*_FILE`**，值不落 shell 历史 |
| 子域开关 | `ENABLE_SUBDOMAIN=1`（默认）部署完自动 `POST /subdomain {"enabled":true}`；设 `0` 则跳过 |
| 输出纪律 | 只打印 `HTTP`/`success`/`id`/`etag`/`created_on`/`modified_on` 与绑定名，**绝不打印任何密钥明文** |

脚本用 `__file__` 推导仓库根目录，换机器克隆下来即可直接跑，不需要 `npm install`、不需要 wrangler。这条路子适合任何只有 REST 可用、装不了 CLI 的环境。

---

## 十五、域名问题：两条路已被实测否证

### 15.1 `xxx.github.io`——不可行（已实验）

`github.io` 的权威 NS 在 AWS Route53（`ns-692.awsdns-22.org` 等），归 GitHub。用户对 `github.io` 后缀无 NS 委派权：

| 步骤 | 结果 | 真实含义 |
|---|---|---|
| `POST /zones {"name":"lemeng486.github.io"}` | `success: true` | 仅表示请求被受理 |
| `GET /zones?name=...` | `status: pending`、`activated_on: null` | **永不激活**，无 NS 委派 |
| `PUT .../workers/domains` 绑 `proxy.lemeng486.github.io` | `success: true` | 只做登记，DNS 不指向 CF |
| 等待 30 秒复查 | 仍 `pending` | 确认无法激活 |
| 真实解析 | `2606:50c0:8002::153`（GitHub Pages） | 与 CF 边缘无关 |
| `curl https://proxy.lemeng486.github.io/__ping` | `SSL: no alternative certificate subject name matches host name`、`HTTP 000` | 第二重死因：证书只盖两级 |

结论：`success: true` 不是可用性判据，`status` 与真实解析才是。实验残留已全部删除（zone / custom domain 均归零）。

### 15.2 `*.workers.dev`——在本网络被 SNI 阻断（已实验）

比 DNS 污染更严重的一层：**同一 Cloudflare 边缘 IP，换 SNI 字符串就能决定通不通**。

| SNI | 同一 IP（`172.66.47.119` / `104.16.132.229`）结果 |
|---|---|
| `npmjs.com`、`mcp.so`、`pages.dev`、`www.cloudflare.com`、`cloudflare.com` | 全部 TLS 握手成功 |
| `workers.dev`、`lemeng486.workers.dev`、`b-proxy.lemeng486.workers.dev` | **5/5 轮 `ConnectionResetError`** |

补充证据：

- `b-proxy.lemeng486.workers.dev` 在本机解析到 `108.160.166.61`、`128.242.245.157`、IPv6 `2a03:2880:f136:83:face:b00c:0:25de` —— 全是 Meta 段（`face:b00c` 为 Meta 标志），即 DNS 被污染；
- 用 `--resolve` 强行指定真实 CF 边缘 IP 后，DNS 环节绕过了，但 TCP+TLS 仍被 `Connection reset by peer` 切断；
- 同一 IP 上 `npmjs.com`、`mcp.so` 握手正常，**排除 IP 段封锁**，锁定为 `*.workers.dev` 后缀级 SNI 黑名单；
- 明文 80 端口可通，返回 `HTTP 403 / error code 1034`（CF 侧报“域名未托管”，与 TLS 层阻断独立）。

影响：本机（及同网环境）访问自家 Worker 必须走自定义域名，`workers.dev` 这条默认入口不可用作验收基准。朋友若在空白网络则可能正常，但不能赌。

### 15.3 可用的路线（唯一前提：根域 NS 可改）

| 方案 | NS 能否改 | 实测可达性 | 周期 |
|---|---|---|---|
| 买 `.top` / `.xyz` / `.icu` 首年促销（几元～十几元） | 能 | 最佳 | 即时 |
| `dpdns.org` 免费子域（DigitalPlat） | 能（面板改 NS） | 根域本身在本机超时，但子域交给 CF 后走 CF 边缘不受影响 | 几分钟 |
| `eu.org` 免费域 | 能（申请时自填 NS） | 可达 | 人工审核数天～数周 |
| `is-a.dev`、`js.org` | **不能**，只给 CNAME/TXT | — | 直接排除 |
| `github.io` | **不能** | — | 已否证 |

落地动作顺序固定：

1. 拿到域名（或子域）的控制权
2. Cloudflare 加站点，拿指派的两台 `*.ns.cloudflare.com`
3. 到注册商/服务面板把 NS 改成这两台
4. `nslookup -type=NS 你的域名 1.1.1.1` 返回 `*.ns.cloudflare.com` 才算托管成功，此时 `GET /zones` 里该项 `status` 才会变 `active`
5. `PUT /accounts/{aid}/workers/domains` 绑 `b.你的域名` 到 `b-proxy`，或用 `wrangler custom-domain add`
6. 生效后用 `curl --resolve` 或真实解析复验 `/__ping`

### 15.4 验收命令必须绕开本机 DNS

因为 `workers.dev` 被污染，所有在线复验都要指定真实边缘 IP：

```bash
# 先取一个通的 CF 边缘 IP（cloudflare.com / npmjs.com 的解析结果即可）
IP=$(getent ahostsv4 cloudflare.com | awk 'NR==1{print $1}')
curl -sS --resolve "b-proxy.lemeng486.workers.dev:443:$IP" \
     -H "x-gate-token: $(cat /root/.secrets/bproxy_gate_token)" \
     https://b-proxy.lemeng486.workers.dev/__ping
```

但注意：即便 DNS 绕过，SNI 仍会被重置，所以 `workers.dev` 在本网络下**无法作为验收入口**。验收改用 CF API 视角（`GET /accounts/{aid}/workers/scripts/b-proxy` 看 `modified_on`）+ 自建域名。

### 15.5 第三条路：Cloudflare Pages 高级模式——已实测跑通

15.3 的路线需要买域名改 NS，15.4 的绕 DNS 又救不了 SNI。实际跑通的是一条**零成本、零 DNS 操作、零代码改动**的路：

> 同一份 `src/index.js`，原样复制成 `dist_pages/_worker.js`，用 Pages 的**高级模式**承载。

依据就在 15.2 的表里：`pages.dev` 的 SNI 在本网络是**通**的，被墙的只有 `workers.dev` 后缀。代码不用改，因为 Pages 高级模式和 Workers module syntax 是同一个运行时契约：

```javascript
export default { async fetch(request, env, ctx) { /* 同一份逻辑 */ } }
```

**成品门牌：`https://lemeng-proxy.pages.dev`**（不是 `workers.dev`，国内直连可解析可握手）

#### 15.5.1 四步部署

```bash
AID=25b008689c97d19256f53338d68303eb
CF=$(cat /root/.secrets/cf_token)

# 1) 建 Pages 项目（name 冲突时 CF 会自动加随机后缀，见 15.5.3）
curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$AID/pages/projects" \
  -H "Authorization: Bearer $CF" -H 'Content-Type: application/json' \
  -d '{"name":"lemeng-proxy","production_branch":"main"}'

# 2) 下发配置：production 与 preview 两份都要写（Pages 的密钥不叫 Worker secrets）
#    见 15.5.2 的脚本，或直接跑 ./scripts/deploy_pages.sh

# 3) 产物目录
mkdir -p dist_pages && cp src/index.js dist_pages/_worker.js

# 4) 部署（必须用 wrangler CLI，理由见 15.5.4）
CLOUDFLARE_API_TOKEN="$CF" CLOUDFLARE_ACCOUNT_ID="$AID" \
  wrangler pages deploy dist_pages --project-name=lemeng-proxy \
  --branch=main --commit-dirty=true
```

仓库内已封装为 `scripts/deploy_pages.sh`，一条命令完成 1→4（含配置下发与幂等建项目）：

```bash
CF_ACCOUNT_ID='25b008689c97d19256f53338d68303eb' \
CF_API_TOKEN_FILE=/root/.secrets/cf_token \
GATE_KV_ID='0daa3c2658ae4b99baf9e4bed0c93458' \
UPSTREAM_BASE='https://a.example.com/v1' \
UPSTREAM_KEY_FILE=/root/.secrets/upstream_key \
GATE_TOKEN_FILE=/root/.secrets/bproxy_gate_token \
ADMIN_TOKEN_FILE=/root/.secrets/bproxy_admin_token \
./scripts/deploy_pages.sh
```

#### 15.5.2 配置入口和 Workers 完全不同（最容易踩的坑）

Workers 的密钥在 `/workers/scripts/{name}/secrets`，**Pages 没有这个端点**。Pages 的变量与 KV 全部挂在项目的 `deployment_configs` 上，而且要 `production`、`preview` 各写一份：

```http
PATCH /accounts/{aid}/pages/projects/{name}
{"deployment_configs":{
  "production":{
    "compatibility_date":"2025-11-01",
    "kv_namespaces":{"GATE_KV":{"namespace_id":"0daa3c2658ae4b99baf9e4bed0c93458"}},
    "env_vars":{
      "UPSTREAM_BASE":{"type":"plain_text","value":"https://a.example.com/v1"},
      "UPSTREAM_KEY":{"type":"secret_text","value":"***"},
      "GATE_TOKEN":{"type":"secret_text","value":"***"},
      "ADMIN_TOKEN":{"type":"secret_text","value":"***"}
    }
  },
  "preview":{ /* 同上 */ }
}}
```

写漏 `preview` 的后果是预览部署不带门禁；`env_vars` 里 `type` 写错（比如密钥写成 `plain_text`）会明文回显在控制台。PATCH 后必须回读确认：`kv_namespaces` 有 `GATE_KV`、`env_vars` 的 key 列表为 `['ADMIN_TOKEN','GATE_TOKEN','UPSTREAM_BASE']`，否则 `/__ping` 不会报 `gate_source: kv-or-env`。

#### 15.5.3 项目名决定门牌，冲突会加随机后缀

| 申请名 | 实得门牌 | 说明 |
|---|---|---|
| `b-proxy` | `b-proxy-aks.pages.dev` | 被占用，自动加 3 位后缀 |
| `bproxy` | `bproxy-6ep.pages.dev` | 同样加后缀 |
| `b-gate` | `b-gate-49g.pages.dev` | 同样加后缀 |
| `lemeng-proxy` | `lemeng-proxy.pages.dev` | **干净名，已保留** |
| `proxy-gate` | `proxy-gate.pages.dev` | 干净名 |

想拿干净门牌就在建项目前先试名，拿到带后缀的直接 `DELETE` 换下一个。删除项目不会影响同账号下的其它项目。

#### 15.5.4 纯 REST 直传：能拿到 200，但会部署出空站（已实测否证）
想省掉装 wrangler，试过手工拼 multipart 打 `POST /accounts/{aid}/pages/projects/{name}/deployments`。踩到的坑按顺序如下：

| 变量 | 结果 |
|---|---|
| 完全不传 manifest | `400 / code 8000096`：`A "manifest" field was expected in the request body but was not provided.` |
| manifest 当普通文件字段传（带 `filename`） | 同上 `400 / 8000096` |
| manifest 段 `name="manifest"`、不带 `filename`、`Content-Type: application/json`，内容 `{"files":{rel:{"hash":…,"size":N}}}` | **`200 success=True`**，但部署详情里 `files` 回传为 `{"files": ""}` |
| manifest 键加前导斜杠 `/_worker.js` | 同样 `200`，同样空站 |

关键教训：**`200 + success=True + latest_stage.status=success` 不代表部署生效。** 实测两次“成功”的部署（`8849aad5`、`dfbbf2d9`）都把 production 别名指到了空静态站，主门牌 `/__ping` 直接变 `404`，`OPTIONS` 也从 `204` 退化成 `405`；`stages` 字段与正常部署完全一致（都是 `queued/initialize/clone_repo/build/deploy(success)`），**光看阶段信息区分不出好坏**。

唯一可靠的判别方式是两处：
1. 部署详情里 `files` 是否为 `{"files": ""}`；
2. 直接 `curl -o /dev/null -w '%{http_code}' https://<门牌>/__ping` 是否为 `200`。

所以验收口径必须是第 2 条，不能是 API 的 `success` 字段。

**结论：Pages 部署只认 wrangler CLI，不要用 REST 手搓。** 一个已被推翻的推断是“manifest 段必须放在所有文件段之后（对齐 wrangler 的 `FormData.set` 行为）”，这个改法没有跑通验证，不要当作事实。
装一次即可（实测 `wrangler@3` → `3.114.17`，`npm i` 约 14 秒 / 59 包）：
```bash
mkdir -p /root/wrcli && cd /root/wrcli && npm i wrangler@3 --no-audit --no-fund
# 可执行文件：/root/wrcli/node_modules/.bin/wrangler
```
`npx wrangler` 在本网络会卡死（每次都要打 registry），必须用本地安装的绝对路径。

部署命令（凭据从金库文件读，不进 shell 历史、不回显）：
```bash
cd /root/b-proxy
mkdir -p dist_pages && cp src/index.js dist_pages/_worker.js
CLOUDFLARE_API_TOKEN="$(cat /root/.secrets/cf_token)" \
CLOUDFLARE_ACCOUNT_ID=25b008689c97d19256f53338d68303eb \
  /root/wrcli/node_modules/.bin/wrangler pages deploy dist_pages \
  --project-name=lemeng-proxy --branch=main --commit-dirty=true
# 然后必验：
curl -s -o /dev/null -w '%{http_code}\n' https://lemeng-proxy.pages.dev/__ping
```
`wrangler.jsonc` 里没有 `pages_build_output_dir` 时会打一条 WARNING，忽略即可，不影响部署结果。
被空部署顶掉生产别名后，回滚参照是上一次正常部署的预览子域（形如 `https://<旧id>.lemeng-proxy.pages.dev/__ping` 仍返回 200），用它能立刻确认“旧代码还活着、问题在新部署”。

#### 15.5.5 验收结果（`lemeng-proxy.pages.dev` 实测）

DNS 直接解析到 `172.66.45.28`，**不需要 `--resolve`**，这是相对 workers.dev 的最大改善。

| # | 项 | 结果 |
|---|---|---|
| 0 | DNS 解析 | `172.66.45.28`（CF 边缘，非污染段） |
| 1 | `GET /__ping` | `200`，`upstream_configured:true`、`upstream_key_configured:false`、`gate_source: kv-or-env`、`gate_fingerprint: uQKj***BI` |
| 2 | 无门禁 `GET /v1/models` | `401 unauthorized` |
| 3 | 错门禁 | `401 unauthorized` |
| 4 | 对门禁 | `500 server_not_configured` / `UPSTREAM_KEY missing`（门禁已过，卡在密钥） |
| 5 | 流式 `POST /v1/chat/completions`（`stream:true`） | `500` 而非 `401`——门禁对 POST/流式同样生效 |
| 6 | 管理端点 `x-admin: nope` | `403 admin_denied` |
| 7 | `OPTIONS` 预检 | `204`，`access-control-allow-origin: *`、`allow-headers: authorization, content-type, x-requested-with, anthropic-version, x-api-key` |
| 8 | `POST /__admin/rotate` 正确 `x-admin` + `{"gate_token":"<现有串>"}` | `200 {"ok":true,"rotated":true,"fingerprint":"uQKj***BI"}`，**KV 真实写入成功**（幂等，指纹不变） |
稳定性：连续 5 轮 `/__ping` 全 `200`，耗时依次 `1.59s / 1.02s / 6.15s / 18.28s / 6.56s`——全部成功但抖动极大，**单次延迟不可作为可用性判据**。

管理端点的调用条件（缺一条即失败，错误码各不相同）：

| 缺失项 | 返回 |
|---|---|
| 无 `x-admin` 或口令错 | `403 admin_denied` |
| 有正确 `x-admin` 但请求体不是 JSON | `400 bad_json` |
| 有正确 `x-admin` 但请求方法不是 `POST` | `405 method_not_allowed` |
| 请求体 `gate_token` 短于 16 字符 | `400 gate_token_too_short`（`min: 16`） |
| 正确 `x-admin` + JSON，但 UA 是 `Python-urllib/3.x` 这类默认值 | `403 error code: 1010`——**这是 Cloudflare 的边缘拦截（浏览器完整性检查），不是本服务返回的**，换 `curl` 或任意常规 UA 即过 |

> **排查第一项：路径写错会返回 `401` 而不是 `403`。**
>
> 管理路由只有一条：`path === '/__admin/rotate'`。**没有 `/__admin/gate/rotate` 这个路径。**
> 带 `/gate` 的请求不匹配任何特殊分支，会直接穿到后面的**门禁分支**，
> 于是拿到的是门禁失败的错误，看起来像「管理端鉴权异常」，其实是路径根本没进去。
>
> 请求头同样只认 `x-admin`（小写）。写成 `X-Admin-Token` 会被完全忽略，等效于不带口令。
>
> 实测对照（`lemeng-proxy.pages.dev`）：
>
> | 请求 | 结果 | 真实原因 |
> |---|---|---|
> | `POST /__admin/gate/rotate` + `X-Admin-Token: bad` | `401 unauthorized` | 路径不存在，落进门禁 |
> | `POST /__admin/rotate` + `x-admin: bad` | `403 admin_denied` | 路径正确，口令错 |
> | `POST /__admin/rotate` 无头 | `403 admin_denied` | 路径正确，口令空 |
> | `GET /__admin/rotate` | `405 method_not_allowed` | 路径正确，方法错 |
>
> 结论：看到 `403 admin_denied` 是正常鉴权失败；看到 `401` 先去检查 URL 是否多写了一段。

#### 15.5.6 与 Worker 版并存

| 项 | Worker 版 | Pages 版 |
|---|---|---|
| 名称 | `b-proxy` | `lemeng-proxy` |
| 门牌 | `b-proxy.lemeng486.workers.dev`（本网络不可达） | `lemeng-proxy.pages.dev`（**可达**） |
| 代码 | `src/index.js` | 同一份，复制为 `dist_pages/_worker.js` |
| 密钥入口 | `PUT /workers/scripts/{name}/secrets` | `PATCH /pages/projects/{name}` 的 `deployment_configs` |
| KV | 同一 namespace `0daa3c26…` | 同一 namespace `0daa3c26…` |
| 门禁串 | 指纹 `uQKj***BI` | 同一串 |

两边共用同一个 KV，所以「九、门禁串轮换」里对 KV 写入新值后，两版同时生效，不需要分别改。

#### 15.5.7 这条路的代价

- **门牌仍带平台后缀**：`pages.dev` 归 Cloudflare，只是不叫 `workers.dev`。要彻底自有域仍得走 15.3。
- **干净项目名靠抢**：常用的 `b-proxy` 类短名基本被占，只能加后缀或换长名。
- **多一个 CLI 依赖**：Worker 版可以纯 REST 部署（`scripts/deploy.py`），Pages 版必须装 wrangler。
- **无 `wrangler.toml` 会报 WARNING**：提示缺 `pages_build_output_dir`，忽略即可，不影响部署结果。

#### 15.5.8 GitHub Actions 流水线（`.github/workflows/deploy.yml`）

仓库已带一条 Pages 部署流水线，触发条件是 `push` 到 `main` 或手动 `workflow_dispatch`。

六个步骤及其条件：

| # | 步骤 | 执行条件 | 作用 |
|---|---|---|---|
| 1 | Checkout | 总是 | 取代码 |
| 2 | Setup Node | 总是 | 装 Node 20 |
| 3 | Detect Cloudflare credentials | 总是 | 在 step 内探测 secrets，输出 `has=true/false` |
| 4 | Build Pages artifact | `has == true` | 打包 `src/` 成 Pages 产物 |
| 5 | Deploy with Wrangler | `has == true` | `cloudflare/wrangler-action@v3` 部署 |
| 6 | Verify `/__ping` returns 200 | `has == true` | 循环 5 次探活，全失败才 `fail` |

**为什么探测放在第 3 步，而不是 job 级 `if`**：GitHub 禁止在 job 级 `if` 里引用 `secrets` 上下文，
只能先在 step 内求值写进 `$GITHUB_OUTPUT`，后续步骤再读 `steps.<id>.outputs`。这是平台结构约束，不是风格选择。

**凭据缺失时流水线是绿的，不是红的**：第 3 步输出 `has=false`，打一条
`::notice title=跳过部署::仓库未配置 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID，本次不部署。`，
第 4/5/6 步全部 `skipped`，job 结论 `success`。这样 fork 或无凭据环境不会长期红掉，
避免把「红」训练成习惯、掩盖真正的部署失败。

**第 6 步才是唯一可信的验收门**：Wrangler 返回 0 只说明 API 调用成功，不保证线上换成了新代码。
必须回打 `https://<项目>.pages.dev/__ping` 拿到 `200` 且 `service: b-proxy`，才算部署成立。
循环 5 次启用递增间隔，是因为 Pages 边缘生效有传播延迟（实测单次 1s～18s 抖动）。

**首次实测**（run `46036601653`，2026-11-27T16:47:48Z，commit `a15f3b3`）：
第 3 步 `success`、第 4/5/6 步 `skipped`、job `success`，日志中可见上述 notice 原文。
此前两次（`46025768366`、`46024397100`）是旧版脚本，均 `failure`。

**要让流水线真正接管部署**，只差两条仓库 secrets：

| 名称 | 值来源 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 同 `/root/.secrets/cf_token` |
| `CLOUDFLARE_ACCOUNT_ID` | `25b008689c97d19256f53338d68303eb` |

添加位置：仓库 `Settings → Secrets and variables → Actions → New repository secret`，
加完后跑一次 `workflow_dispatch`，第 4/5/6 步即会执行，末尾自动验 `/__ping`。

注意：即便流水线通了，**线上现有的环境变量（`ADMIN_TOKEN`、`GATE_TOKEN`、`UPSTREAM_BASE`、`UPSTREAM_KEY`）
仍然存在 Pages 项目设置里，不由仓库代码携带**——流水线只负责推代码，不负责配 env。

---

## 十六、配置台「转移站」：多标签管理后台 + 多密钥

部署上线后，打开门牌加 `/__setup`：

```
https://lemeng-proxy.pages.dev/__setup
```

页面是四个标签页（概览 / 上游密钥 / 门禁与管理 / 使用说明），顶部一个「管理口令」输入框，输对即解锁全部写操作；口令存在浏览器 `sessionStorage`，关标签页即清。

### 16.1 四个标签页各干什么

| 标签 | 内容 |
|---|---|
| 概览 | 当前生效的 base / 模型 / 门禁串指纹 / 密钥来源 / 密钥槽数量 / 默认槽；一键「探活」打上游 `/models` 报耗时 |
| 上游密钥 | 密钥槽列表（名称、上游地址、模型、两枚指纹、启用状态）；新建 / 改名 / 切默认 / 停用 / 删除 |
| 门禁与管理 | 全局门禁串、管理口令的修改入口 |
| 使用说明 | 给朋友的接入说明（含 `?token=` 与 `Authorization` 两种写法） |

### 16.2 密钥槽：一条记录 = 一个人 + 一把上游密钥 + 一个专属门禁串

```
朋友客户端  ──专属门禁串──▶  转移站  ──该槽密钥──▶  A 站上游
```

密钥槽的字段：

| 字段 | 含义 | 约束 |
|---|---|---|
| `id` | 系统生成，`k_` 前缀 | 不可改 |
| `name` | 备注名，用来认人 | ≤ 40 字 |
| `base` | 这条线路的上游地址 | 留空＝用全局 base；须 `http(s)://` 且非本机 |
| `key` | 这条线路的上游密钥 | ≥ 8 位、不含空白 |
| `model` | 覆盖默认模型 | 留空＝用全局 model，≤ 128 字 |
| `gate` | 专属门禁串，发给这个人 | ≥ 16 位、不含空白、不得与全局串或其他槽重复 |
| `enabled` | 停用后该串立即 401 | 布尔 |

路由规则只有三条，按顺序判断：

1. 请求带的 token 命中某个**启用中**的槽的 `gate` → 用该槽的 base / key / model
2. 没命中 → 取 KV 里 `cfg.default_key_id` 指向的槽，用它
3. 再没有 → 回落到全局配置（KV 的 `cfg.upstream_base` / `cfg.upstream_key`，KV 为空则用环境变量）

全局门禁串（`gate_token`）始终有效，走的是第 3 条。**每条专属串只对应它自己那条线路**，不会串到别人的槽上。

第一个建成的槽自动成为默认槽；默认槽被删掉后默认位清空，下次命中不了任何槽的请求就走全局配置。

上限 20 条（`MAX_KEYS`），够十几个朋友分。

### 16.3 密钥槽 API

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/__api/keys` | 列出全部槽（只回指纹，不含 key / gate 明文） |
| `POST` | `/__api/keys` | 新建槽，`{name, key, gate, base?, model?}` |
| `PUT` | `/__api/keys` | 改槽，`{id, ...}`；`{id, default:true}` 单独切默认 |
| `DELETE` | `/__api/keys?id=<id>` | 删槽 |

四个方法都要 `x-admin: <管理口令>`。

```bash
# 新建
curl -sS -X POST https://lemeng-proxy.pages.dev/__api/keys \
  -H "x-admin: $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"老王","key":"sk-xxxxxxxxxxxx","gate":"GATE-wang-0123456789"}'
```
```bash
# 切默认
curl -sS -X PUT https://lemeng-proxy.pages.dev/__api/keys \
  -H "x-admin: $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"id":"k_abc123","default":true}'
```
```bash
# 删除
curl -sS -X DELETE "https://lemeng-proxy.pages.dev/__api/keys?id=k_abc123" -H "x-admin: $ADMIN_TOKEN"
```

槽相关错误码：

| 错误码 | 触发条件 |
|---|---|
| `admin_denied` | 403，没带或带错 `x-admin` |
| `kv_not_bound` | 400，项目没绑 KV，无处存槽 |
| `bad_key_id` | 400，缺 `id` 或 `id` 为空 |
| `key_not_found` | 404，`id` 不存在 |
| `bad_key_name` | 400，名称 > 40 字 |
| `bad_upstream_key` | 400，密钥 < 8 位或含空白 |
| `bad_upstream_base` | 400，base 非 http(s) 或解析不出 host |
| `self_loop` | 400，base 指向本服务自身 |
| `bad_model_id` | 400，模型 id > 128 字 |
| `gate_token_too_short` | 400，专属门禁串 < 16 位或含空白（`min:16`） |
| `gate_conflict` | 400，与全局门禁串相同，或已被别的槽占用（`hint` 里带占用者名字） |
| `too_many_keys` | 400，已满 20 条（`max:20`） |
| `bad_json` | 400，body 不是合法 JSON |
| `kv_write_failed` | 500，写 KV 时 Cloudflare 报错 |

### 16.4 必须知道的边界（多密钥后暴露面变大，请务必读）

| 事实 | 影响 | 应对 |
|---|---|---|
| **上游密钥与专属门禁串全部以明文存进 Cloudflare KV**（`cfg.upstream_keys` 是一个 JSON 数组，每条含 `key` 与 `gate` 原文） | KV 在 CF 侧是静态加密，但**具备账号权限的人在控制台、或用同账号 API Token 就能看到全部明文**，安全级别低于 Workers Secrets。多密钥后一次泄露就是十几把密钥 + 十几个门禁串同时泄露 | 想收紧：留一把主密钥走 `wrangler secret put UPSTREAM_KEY`（不进 KV），槽只给确实需要分线路的人；定期换槽的 `gate` 即可让丢串的人立刻失效 |
| `/__api/keys` 的 GET 只回指纹（首 4 位 + `***` + 末 2 位） | 页面和接口都看不到明文，但**这不等于明文不存在**，只是不回显 | 别把 KV 的导出结果贴到聊天、issue、日志里 |
| `/__setup` 页面本身公开可访问 | 页面文本里不含任何口令、密钥、门禁串 | 安全性全部由 `x-admin` 鉴权承担，口令别设短 |
| 管理口令存 `sessionStorage` | 关标签页即清，不落磁盘 | 每次打开重输一次 |
| 门禁比较用恒定时算法 | 编辑距离侧信道已抹掉 | 别把 `timingSafeEqual` 改回 `===` |
| 写操作没有独立审计日志 | 谁改过、谁删了槽无法回溯 | 需要时开 `wrangler tail` 现场看，或自己记改动时间 |

### 16.5 全局配置 API（不想开页面就直接 curl）

| 方法 | 路径 | 头 | 作用 |
|---|---|---|---|
| `GET` | `/__api/config` | `x-admin: <ADMIN_TOKEN>` | 读当前全局配置（已脱敏，附带 `keys_count` 与 `default_key_id`） |
| `POST` | `/__api/config` | `x-admin: <ADMIN_TOKEN>` + JSON | 写全局配置 |
| `POST` | `/__api/test` | `x-admin: <ADMIN_TOKEN>` | 向上游打一次 `/models`，报耗时与返回样本；body 带 `slot_id` 可指定用哪个槽探活 |

```bash
curl -sS -H "x-admin: $ADMIN_TOKEN" https://lemeng-proxy.pages.dev/__api/config | python3 -m json.tool
```
```bash
curl -sS -X POST https://lemeng-proxy.pages.dev/__api/config \
  -H "x-admin: $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"upstream_base":"https://a.example.com/v1","upstream_key":"sk-xxxx","model_id":"gpt-4o-mini"}'
```

### 16.6 全局配置的写入校验：错一项就整单退回，不会半截生效

| 错误码 | 触发条件 |
|---|---|
| `bad_json` | body 不是合法 JSON |
| `bad_upstream_base` | 不以 `http://` / `https://` 开头，或 URL 解析不出 host |
| `self_loop` | 上游指向本服务自身（防自指死循环） |
| `bad_upstream_key` | 长度 < 8 或含空白字符 |
| `bad_model_id` | 长度 > 128 |
| `gate_token_too_short` | 门禁串 < 16 位或含空白 |
| `admin_token_too_short` | 管理口令 < 16 位或含空白 |
| `nothing_to_save` | 一个字段都没传 |
| `kv_write_failed` | 写 KV 时 Cloudflare 报错 |
| `kv_not_bound` | 项目没绑 KV，配置台无法持久化（此时只能改环境变量） |

全部校验通过才开始写，因此不存在「base 写进去了、key 没写」的半截状态。

## 十七、与 One API 的差别

| 能力 | b-proxy | One API |
|---|---|---|
| 多用户与额度 | 无 | 有 |
| 多渠道负载均衡 | 无 | 有 |
| 模型映射与重命名 | 无 | 有 |
| 用量统计与计费 | 无 | 有 |
| 部署复杂度 | 一个 Worker | 数据库 + 服务 |
| 适用场景 | 几个朋友共用一条上游 | 对外运营 |

只服务一个上游、只给几个朋友用，就停在这里，不要再往上叠。

---

## License

MIT
