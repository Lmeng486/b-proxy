/**
 * b-proxy —— 极简反向代理 + 密钥注入器 + 网页配置台
 *
 * 链路：朋友客户端 -> 本站(B站) -> 上游(A站)
 * 职责：鉴权门禁 -> 清洗请求头 -> 注入真实密钥 -> 原样流式回转
 * 不做：存对话、管用户、记额度、模型映射
 *
 * 环境变量（Secret）：
 *   UPSTREAM_BASE  上游基址，例如 https://a.example.com/v1 （不带尾斜杠）
 *   UPSTREAM_KEY   上游真实密钥，只存在服务端
 *   GATE_TOKEN     门禁串，发给朋友；KV 里可覆盖实现热轮换
 *   ADMIN_TOKEN    管理端点口令
 *   MODEL_ID       可选，默认模型名，仅作记录与探活提示
 * KV 绑定：
 *   GATE_KV        可选。存在则优先读，支持 /__admin/rotate 秒级换串，
 *                  也支持 /__setup 网页自助写上游配置。
 *
 * 配置读取顺序：KV 优先（cfg.*），回落环境变量。
 *   cfg.upstream_base / cfg.upstream_key / cfg.model_id / cfg.admin_token
 *   gate_token（沿用旧键名）
 *
 * 自我维护的配置台：
 *   GET  /__setup        网页表单（自包含，不引外链）
 *   GET  /__api/config   读当前配置（脱敏，需 x-admin）
 *   POST /__api/config   写配置到 KV（需 x-admin）
 *   POST /__api/test     用当前配置向上游探活（需 x-admin）
 *   POST /__admin/rotate 热轮换门禁串（旧接口，保留）
 */

const STRIP_REQ = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'authorization',
  'accept-encoding', // 让上游回明文，避免二次解压
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-worker',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
]);

const STRIP_RESP = [
  'content-length', // 必须删，否则流被截断
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'set-cookie',
];

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, x-requested-with, anthropic-version, x-api-key, x-admin',
  'access-control-max-age': '86400',
};

const KV = {
  gate: 'gate_token',
  base: 'cfg.upstream_base',
  key: 'cfg.upstream_key',
  model: 'cfg.model_id',
  admin: 'cfg.admin_token',
  keys: 'cfg.upstream_keys',
  def: 'cfg.default_key_id',
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });
}

function html(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      ...extra,
    },
  });
}

/** 指纹：只露首 4 末 2，任何响应里都不出现明文 */
function fp(s) {
  if (typeof s !== 'string' || !s) return null;
  if (s.length <= 8) return s.slice(0, 2) + '***';
  return s.slice(0, 4) + '***' + s.slice(-2);
}

/** 读 KV，任何异常都静默回落 */
async function kvGet(env, key) {
  if (!env.GATE_KV) return '';
  try {
    const v = await env.GATE_KV.get(key);
    return typeof v === 'string' ? v.trim() : '';
  } catch (_) {
    return '';
  }
}

/** 优先 KV，回落环境变量；两类都容忍空值 */
async function effectiveGate(env) {
  const v = await kvGet(env, KV.gate);
  if (v && v.length >= 8) return v;
  return env.GATE_TOKEN || '';
}

async function effectiveAdmin(env) {
  const v = await kvGet(env, KV.admin);
  if (v && v.length >= 16) return v;
  return env.ADMIN_TOKEN || '';
}

/** 上游三项配置：KV 优先、env 回落 */
async function effectiveConfig(env) {
  const base = (await kvGet(env, KV.base)) || env.UPSTREAM_BASE || '';
  const key = (await kvGet(env, KV.key)) || env.UPSTREAM_KEY || '';
  const model = (await kvGet(env, KV.model)) || env.MODEL_ID || '';
  return {
    base: base.replace(/\/+$/, ''),
    key,
    model,
    source: env.GATE_KV ? 'kv-or-env' : 'env',
  };
}

/** 从 Authorization / x-api-key / ?token= / ?key= 四处取候选串 */
function presentedTokens(request) {
  const url = new URL(request.url);
  const out = [];
  const auth = request.headers.get('authorization') || '';
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    out.push((m ? m[1] : auth).trim());
  }
  const xk = request.headers.get('x-api-key');
  if (xk) out.push(xk.trim());
  const q = url.searchParams.get('token');
  if (q) out.push(q.trim());
  const qk = url.searchParams.get('key');
  if (qk) out.push(qk.trim());
  return out.filter(Boolean);
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ─────────────────── 多密钥槽（KV: cfg.upstream_keys） ─────────────────── */
const MAX_KEYS = 20;

function newKeyId() {
  return 'k_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function parseKeys(raw) {
  if (!raw) return [];
  try {
    const a = JSON.parse(raw);
    return Array.isArray(a) ? a : [];
  } catch (_) {
    return [];
  }
}

async function loadKeys(env) {
  const list = parseKeys(await kvGet(env, KV.keys));
  return list.filter((s) => s && typeof s.id === 'string' && typeof s.key === 'string');
}

async function saveKeys(env, arr) {
  await env.GATE_KV.put(KV.keys, JSON.stringify(arr));
}

/** 对外表示：永不含 key / gate 明文 */
function sanitizeKey(s) {
  return {
    id: s.id,
    name: s.name || '',
    base: s.base || null,
    model: s.model || null,
    key_fingerprint: fp(s.key),
    gate_fingerprint: fp(s.gate),
    enabled: Boolean(s.enabled),
    created_at: s.created_at || null,
  };
}

/** 校验一条密钥槽；返回 { error, hint } 或 { value } */
function checkSlot(p, reqHost, others, selfId, globalGate) {
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  if (name.length > 40) return { error: 'bad_key_name', hint: '名称不超过 40 字' };

  const key = typeof p.key === 'string' ? p.key.trim() : '';
  if (!key) return { error: 'bad_upstream_key', hint: '密钥不能为空' };
  if (key.length < 8 || /\s/.test(key)) return { error: 'bad_upstream_key', hint: '至少 8 位且不含空格' };

  const rawBase = typeof p.base === 'string' ? p.base.trim() : '';
  let base = '';
  if (rawBase) {
    if (!/^https?:\/\//i.test(rawBase)) {
      return { error: 'bad_upstream_base', hint: '必须以 http:// 或 https:// 开头' };
    }
    let u;
    try {
      u = new URL(rawBase);
    } catch (_) {
      return { error: 'bad_upstream_base', hint: '不是合法 URL' };
    }
    if (!u.host) return { error: 'bad_upstream_base', hint: '缺少主机名' };
    if (reqHost && u.host === reqHost) {
      return { error: 'self_loop', hint: '上游不能指向本服务自身' };
    }
    base = rawBase.replace(/\/+$/, '');
  }

  const model = typeof p.model === 'string' ? p.model.trim() : '';
  if (model.length > 128) return { error: 'bad_model_id', hint: '长度超过 128' };

  const gate = typeof p.gate === 'string' ? p.gate.trim() : '';
  if (gate) {
    if (gate.length < 16 || /\s/.test(gate)) {
      return { error: 'gate_token_too_short', min: 16, hint: '至少 16 位且不含空格' };
    }
    if (globalGate && timingSafeEqual(gate, globalGate)) {
      return { error: 'gate_conflict', hint: '这条门禁串与全局门禁串相同' };
    }
    const dup = others.find((s) => s.id !== selfId && s.gate && timingSafeEqual(s.gate, gate));
    if (dup) return { error: 'gate_conflict', hint: '这条门禁串已被「' + (dup.name || dup.id) + '」占用' };
  }

  return { value: { name, base, key, model, gate } };
}

/* ── /__api/keys：密钥槽增删改查 ── */
async function apiKeys(request, env) {
  const admin = await effectiveAdmin(env);
  const given = (request.headers.get('x-admin') || '').trim();
  if (!admin || !timingSafeEqual(given, admin)) {
    return json({ ok: false, error: 'admin_denied' }, 403);
  }
  if (!env.GATE_KV) return json({ ok: false, error: 'kv_not_bound' }, 400);

  const url = new URL(request.url);
  const list = await loadKeys(env);
  const defId = await kvGet(env, KV.def);
  const method = request.method;

  if (method === 'GET' || method === 'HEAD') {
    return json({
      ok: true,
      default_key_id: defId || null,
      count: list.length,
      keys: list.map(sanitizeKey),
    });
  }

  const reqHost = (() => {
    try {
      return new URL(request.url).host;
    } catch (_) {
      return '';
    }
  })();

  if (method === 'DELETE') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!id) return json({ ok: false, error: 'bad_key_id' }, 400);
    const rest = list.filter((s) => s.id !== id);
    if (rest.length === list.length) return json({ ok: false, error: 'key_not_found' }, 404);
    try {
      await saveKeys(env, rest);
      if (defId === id) await env.GATE_KV.put(KV.def, '');
    } catch (e) {
      return json({ ok: false, error: 'kv_write_failed', detail: String(e && e.message ? e.message : e) }, 500);
    }
    return json({ ok: true, deleted: id, count: rest.length });
  }

  if (method !== 'POST' && method !== 'PUT') {
    return json({ ok: false, error: 'method_not_allowed' }, 405);
  }

  let payload;
  try {
    payload = await request.json();
  } catch (_) {
    return json({ ok: false, error: 'bad_json' }, 400);
  }
  if (!payload || typeof payload !== 'object') return json({ ok: false, error: 'bad_json' }, 400);

  const globalGate = await effectiveGate(env);

  if (method === 'POST') {
    if (list.length >= MAX_KEYS) {
      return json({ ok: false, error: 'too_many_keys', max: MAX_KEYS }, 400);
    }
    const chk = checkSlot(payload, reqHost, list, '', globalGate);
    if (chk.error) return json({ ok: false, error: chk.error, hint: chk.hint, min: chk.min }, 400);
    if (!chk.value.gate) {
      return json({ ok: false, error: 'gate_token_too_short', hint: '专属门禁串不能为空' }, 400);
    }
    const slot = {
      id: newKeyId(),
      name: chk.value.name || chk.value.gate.slice(0, 4) + '***',
      base: chk.value.base,
      key: chk.value.key,
      model: chk.value.model,
      gate: chk.value.gate,
      enabled: true,
      created_at: new Date().toISOString(),
    };
    const next = list.concat([slot]);
    try {
      await saveKeys(env, next);
      if (!defId) await env.GATE_KV.put(KV.def, slot.id);
    } catch (e) {
      return json({ ok: false, error: 'kv_write_failed', detail: String(e && e.message ? e.message : e) }, 500);
    }
    return json({ ok: true, key: sanitizeKey(slot), count: next.length, default_key_id: defId || slot.id });
  }

  // PUT：部分更新（enabled / name / base / key / gate / model / default）
  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  if (!id) return json({ ok: false, error: 'bad_key_id' }, 400);
  const idx = list.findIndex((s) => s.id === id);
  if (idx < 0) return json({ ok: false, error: 'key_not_found' }, 404);
  const cur = list[idx];

  if (payload.default === true) {
    try {
      await env.GATE_KV.put(KV.def, id);
    } catch (e) {
      return json({ ok: false, error: 'kv_write_failed', detail: String(e && e.message ? e.message : e) }, 500);
    }
    return json({ ok: true, default_key_id: id, key: sanitizeKey(cur) });
  }

  const merged = {
    name: typeof payload.name === 'string' ? payload.name : cur.name,
    base: typeof payload.base === 'string' ? payload.base : cur.base,
    key: typeof payload.key === 'string' ? payload.key : cur.key,
    model: typeof payload.model === 'string' ? payload.model : cur.model,
    gate: typeof payload.gate === 'string' ? payload.gate : cur.gate,
  };
  const chk = checkSlot(merged, reqHost, list, id, globalGate);
  if (chk.error) return json({ ok: false, error: chk.error, hint: chk.hint, min: chk.min }, 400);
  const next = list.slice();
  next[idx] = Object.assign({}, cur, {
    name: chk.value.name,
    base: chk.value.base,
    key: chk.value.key,
    model: chk.value.model,
    gate: chk.value.gate,
    enabled: payload.enabled === undefined ? cur.enabled : Boolean(payload.enabled),
  });
  try {
    await saveKeys(env, next);
  } catch (e) {
    return json({ ok: false, error: 'kv_write_failed', detail: String(e && e.message ? e.message : e) }, 500);
  }
  return json({ ok: true, key: sanitizeKey(next[idx]), count: next.length });
}

/* ─────────────────── 配置台页面（自包含，无外链） ─────────────────── */

const SETUP_HTML = [
  '<!doctype html>',
  '<html lang="zh-CN">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<meta name="robots" content="noindex,nofollow">',
  '<title>转移站 · 配置台</title>',
  '<style>',
  ':root{color-scheme:light}',
  '*{box-sizing:border-box}',
  'body{margin:0 auto;padding:26px 16px 60px;max-width:840px;font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC","Microsoft YaHei",sans-serif;background:#f4f6fb;color:#1f2330;-webkit-font-smoothing:antialiased}',
  'header{margin:0 0 20px}',
  'h1{font-size:22px;margin:0 0 6px;letter-spacing:.3px;font-weight:650}',
  'h1 .dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:linear-gradient(135deg,#4f8bff,#2f6bff);margin-right:9px;vertical-align:middle;box-shadow:0 0 0 4px rgba(47,107,255,.14)}',
  '.sub{margin:0;color:#6b7385;font-size:13px;line-height:1.7}',
  '.card{background:#fff;border:1px solid #e4e9f2;border-radius:14px;padding:18px;margin:0 0 16px;box-shadow:0 1px 2px rgba(24,35,68,.04)}',
  '.tabs{display:flex;gap:4px;margin:0 0 16px;padding:4px;background:#e9edf7;border-radius:12px;overflow:auto}',
  '.tab{flex:0 0 auto;padding:9px 16px;border:0;border-radius:9px;background:transparent;color:#5b6377;font-size:14px;cursor:pointer;white-space:nowrap}',
  '.tab:hover{color:#1f2330}',
  '.tab.on{background:#fff;color:#1b4dd8;font-weight:600;box-shadow:0 1px 3px rgba(24,35,68,.10)}',
  '.panel{display:none}',
  '.panel.on{display:block}',
  'h2{display:flex;align-items:center;gap:9px;font-size:15px;font-weight:650;margin:0 0 14px;color:#1f2330}',
  'h2 .bar{width:3px;height:14px;border-radius:2px;background:linear-gradient(180deg,#4f8bff,#2f6bff)}',
  'label{display:block;margin:0 0 14px}',
  'label:last-child{margin-bottom:0}',
  '.lbl{display:block;font-size:12px;color:#5b6377;margin-bottom:6px;font-weight:500}',
  'input,select{width:100%;padding:10px 12px;border-radius:9px;border:1px solid #dce2ee;background:#fbfcfe;color:#1f2330;font:14px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
  'input:focus,select:focus{outline:none;border-color:#8fb0ff;background:#fff;box-shadow:0 0 0 3px rgba(47,107,255,.12)}',
  '.hint{display:block;font-size:12px;color:#8b93a7;margin:5px 0 0;line-height:1.6}',
  '.row{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0 0}',
  'button{flex:1 1 140px;padding:10px 16px;border-radius:9px;border:1px solid #dce2ee;background:#fff;color:#1f2330;font-size:14px;cursor:pointer;transition:background .15s,border-color .15s}',
  'button:hover{background:#f2f5fb}',
  'button:disabled{opacity:.5;cursor:not-allowed}',
  'button.pri{background:#2f6bff;border-color:#2f6bff;color:#fff}',
  'button.pri:hover{background:#1f5aee}',
  'button.sm{flex:0 0 auto;padding:5px 10px;font-size:12px;border-radius:7px}',
  'button.danger{color:#c2261f;border-color:#f2cecb}',
  'button.danger:hover{background:#fdf4f3}',
  'table{width:100%;border-collapse:collapse;font-size:13px}',
  'th{text-align:left;padding:8px 6px;border-bottom:1px solid #e8ecf4;color:#6b7385;font-weight:600;font-size:12px;white-space:nowrap}',
  'td{padding:10px 6px;border-bottom:1px solid #f1f4fa;vertical-align:middle}',
  'tr:last-child td{border-bottom:0}',
  '.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;color:#4a5468;word-break:break-all}',
  '.pill{display:inline-block;margin:2px 4px 2px 0;padding:2px 9px;border-radius:999px;font-size:11px;background:#eef2fb;color:#4a5468}',
  '.pill.on{background:#e8f7ee;color:#15803d}',
  '.pill.off{background:#f3f4f6;color:#8b93a7}',
  '.pill.def{background:#eaf1ff;color:#1b4dd8}',
  '#msg{margin:14px 0 0;font-size:13px;min-height:20px;white-space:pre-wrap;word-break:break-all}',
  '.ok{color:#15803d}.bad{color:#c2261f}.dim{color:#8b93a7}',
  'pre{margin:14px 0 0;padding:14px;border-radius:10px;background:#fbfcfe;border:1px solid #e8ecf4;color:#4a5468;font:12px/1.65 ui-monospace,Menlo,Consolas,monospace;overflow:auto;max-height:320px;white-space:pre-wrap;word-break:break-all}',
  '.kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:9px 18px;margin:0;font-size:13px}',
  '.kv dt{color:#6b7385;white-space:nowrap}',
  '.kv dd{margin:0;color:#1f2330;word-break:break-all}',
  '.fp{font-family:ui-monospace,Menlo,monospace;font-size:12px;color:#3f4a60}',
  '.empty{padding:20px;text-align:center;color:#8b93a7;font-size:13px;background:#fafbfe;border:1px dashed #e1e7f1;border-radius:10px}',
  'footer{margin:22px 0 0;color:#96a0b4;font-size:12px;text-align:center;line-height:1.8}',
  'code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;background:#eef2fb;border-radius:5px;padding:1px 6px;color:#2b4b8f}',
  '</style>',
  '</head>',
  '<body>',
  '<header>',
  '<h1><span class="dot"></span>转移站</h1>',
  '<p class="sub">朋友客户端 → 转移站 → A 站上游。请求进来按门禁串选一把密钥，换掉再转发出去。</p>',
  '</header>',
  '<div class="card">',
  '<h2><span class="bar"></span>验明身份</h2>',
  '<label><span class="lbl">管理口令 ADMIN_TOKEN</span>',
  '<input id="adm" type="password" autocomplete="off" placeholder="输入 ADMIN_TOKEN">',
  '<span class="hint">只放在当前标签页的 sessionStorage，关掉浏览器即忘</span></label>',
  '<div class="row"><button id="bLoad" class="pri">读取当前配置</button></div>',
  '<p id="msg"></p>',
  '</div>',
  '<nav class="tabs" id="tabs">',
  '<button class="tab on" data-tab="overview">概览</button>',
  '<button class="tab" data-tab="keys">上游密钥</button>',
  '<button class="tab" data-tab="security">门禁与管理</button>',
  '<button class="tab" data-tab="help">使用说明</button>',
  '</nav>',
  '<section class="panel on" data-panel="overview">',
  '<div class="card">',
  '<h2><span class="bar"></span>当前状态</h2>',
  '<dl class="kv" id="ovList"><dt>状态</dt><dd>尚未读取。先在上面填管理口令，点「读取当前配置」。</dd></dl>',
  '<div class="row">',
  '<button id="bTest">向上游探活</button>',
  '<button id="bRefresh">刷新状态</button>',
  '</div>',
  '<pre id="log">等待读取…</pre>',
  '</div>',
  '</section>',
  '<section class="panel" data-panel="keys">',
  '<div class="card">',
  '<h2><span class="bar"></span>已配置的密钥</h2>',
  '<div id="keyList"><div class="empty">尚未读取。</div></div>',
  '<p class="hint">每一把密钥可绑定一条专属门禁串；朋友拿哪串就走哪把钥匙。全局门禁串一律走「默认」那把；每条专属串只对应它自己那条线路。</p>',
  '</div>',
  '<div class="card">',
  '<h2><span class="bar"></span>新增密钥</h2>',
  '<label><span class="lbl">名称（给自己看的备注）</span>',
  '<input id="nkName" type="text" autocomplete="off" placeholder="例如 小明 / 测试机 / 备用线路"></label>',
  '<label><span class="lbl">上游基址 BASE</span>',
  '<input id="nkBase" type="text" autocomplete="off" spellcheck="false" placeholder="https://a.example.com/v1">',
  '<span class="hint">必须 http:// 或 https:// 开头，不带尾斜杠，通常含 /v1</span></label>',
  '<label><span class="lbl">上游密钥 KEY</span>',
  '<input id="nkKey" type="password" autocomplete="off" spellcheck="false" placeholder="sk-...">',
  '<span class="hint">至少 8 位、不含空白；只进 KV，页面永不回显</span></label>',
  '<label><span class="lbl">专属门禁串 GATE</span>',
  '<input id="nkGate" type="password" autocomplete="off" spellcheck="false" placeholder="至少 16 位，发给这位朋友">',
  '<span class="hint">这串就是这位朋友的 API Key；换串等于立刻收回这条线路</span></label>',
  '<label><span class="lbl">默认模型（可选，仅记录）</span>',
  '<input id="nkModel" type="text" autocomplete="off" spellcheck="false" placeholder="gpt-4o-mini"></label>',
  '<div class="row"><button id="bKeyAdd" class="pri">添加密钥</button></div>',
  '</div>',
  '</section>',
  '<section class="panel" data-panel="security">',
  '<div class="card">',
  '<h2><span class="bar"></span>默认上游（兜底配置）</h2>',
  '<label><span class="lbl">UPSTREAM_BASE · 上游基址</span>',
  '<input id="base" type="text" autocomplete="off" spellcheck="false" placeholder="https://a.example.com/v1"></label>',
  '<label><span class="lbl">UPSTREAM_KEY · 上游密钥（留空表示不改动）</span>',
  '<input id="key" type="password" autocomplete="off" spellcheck="false" placeholder="sk-..."></label>',
  '<label><span class="lbl">MODEL_ID · 默认模型（可选，仅记录）</span>',
  '<input id="model" type="text" autocomplete="off" spellcheck="false" placeholder="gpt-4o-mini"></label>',
  '<div class="row"><button id="bSave" class="pri">保存到 KV</button></div>',
  '</div>',
  '<div class="card">',
  '<h2><span class="bar"></span>全局门禁串</h2>',
  '<label><span class="lbl">GATE_TOKEN（留空表示不改动，至少 16 位）</span>',
  '<input id="gate" type="password" autocomplete="off" spellcheck="false" placeholder="发给朋友的那串">',
  '<span class="hint">全局串走默认上游；改完旧串立即失效，记得同步给还在用它的朋友</span></label>',
  '<div class="row"><button id="bGateSave">更新门禁串</button></div>',
  '</div>',
  '<div class="card">',
  '<h2><span class="bar"></span>管理口令</h2>',
  '<label><span class="lbl">新 ADMIN_TOKEN（至少 16 位）</span>',
  '<input id="adminNew" type="password" autocomplete="off" spellcheck="false" placeholder="换一个新口令">',
  '<span class="hint">换完当前口令立即作废，页面会自动改用新的</span></label>',
  '<div class="row"><button id="bAdminSave">更换管理口令</button></div>',
  '</div>',
  '</section>',
  '<section class="panel" data-panel="help">',
  '<div class="card">',
  '<h2><span class="bar"></span>朋友怎么接</h2>',
  '<dl class="kv">',
  '<dt>Base URL</dt><dd class="fp" id="hpBase">https://lemeng-proxy.pages.dev/v1</dd>',
  '<dt>API Key</dt><dd>他拿到的那条门禁串（或你发给他的专属串）</dd>',
  '<dt>模型名</dt><dd>上游真实模型名，例如 <code>gpt-4o-mini</code></dd>',
  '</dl>',
  '<p class="hint">三种鉴权写法都认：<code>Authorization: Bearer &lt;门禁串&gt;</code>、<code>x-api-key: &lt;门禁串&gt;</code>、<code>?token=&lt;门禁串&gt;</code>。</p>',
  '<p class="hint">想收回某个人的权限：在「上游密钥」里停用或删掉他那把，或者只换他的专属门禁串，不影响其他人。</p>',
  '</div>',
  '<div class="card">',
  '<h2><span class="bar"></span>排查</h2>',
  '<dl class="kv">',
  '<dt>GET /__ping</dt><dd>探针，不消耗上游额度，返回配置是否就位与指纹</dd>',
  '<dt>GET /__setup</dt><dd>本页面</dd>',
  '<dt>401</dt><dd>门禁串不对，或那把密钥已停用</dd>',
  '<dt>500 server_not_configured</dt><dd>一条门禁串都没配，或上游基址/密钥为空</dd>',
  '</dl>',
  '</div>',
  '</section>',
  '<footer>页面不回显任何密钥明文，只给指纹 · 配置写入 Cloudflare KV，服务端读取</footer>',
  '<script>',
  '(function(){',
  '  var MSG = document.getElementById("msg");',
  '  var LOG = document.getElementById("log");',
  '  var STATE = { keys: [], def: null, cfg: null };',
  '  function el(id){ return document.getElementById(id); }',
  '  function setMsg(t, cls){ MSG.textContent = t || ""; MSG.className = cls || ""; }',
  '  function setLog(t){ if (LOG) LOG.textContent = t; }',
  '  function token(){ return (el("adm").value || "").trim(); }',
  '  function remember(){ try { sessionStorage.setItem("transfer_admin", token()); } catch(e){} }',
  '  function restore(){ try { var v = sessionStorage.getItem("transfer_admin"); if (v) el("adm").value = v; } catch(e){} }',
  '  function head(){ return { "x-admin": token(), "content-type": "application/json" }; }',
  '  function api(path, opt){',
  '    opt = opt || {};',
  '    var init = { method: opt.method || "GET", headers: head(), cache: "no-store" };',
  '    if (opt.body) init.body = JSON.stringify(opt.body);',
  '    return fetch(path, init).then(function(r){',
  '      return r.json().then(function(j){ return { status: r.status, j: j }; });',
  '    });',
  '  }',
  '  function busy(v){',
  '    ["bLoad","bSave","bTest","bRefresh","bKeyAdd","bGateSave","bAdminSave"].forEach(function(i){',
  '      var n = el(i); if (n) n.disabled = !!v;',
  '    });',
  '  }',
  '  function needToken(){ if (!token()) { setMsg("先填管理口令", "bad"); return false; } remember(); return true; }',
  '',
  '  function tabs(){',
  '    var bar = el("tabs");',
  '    bar.addEventListener("click", function(e){',
  '      var b = e.target.closest(".tab"); if (!b) return;',
  '      var name = b.getAttribute("data-tab");',
  '      Array.prototype.forEach.call(bar.querySelectorAll(".tab"), function(x){ x.classList.toggle("on", x === b); });',
  '      Array.prototype.forEach.call(document.querySelectorAll(".panel"), function(p){',
  '        p.classList.toggle("on", p.getAttribute("data-panel") === name);',
  '      });',
  '    });',
  '  }',
  '',
  '  function row(dt, dd){',
  '    var a = document.createElement("dt"); a.textContent = dt;',
  '    var b = document.createElement("dd");',
  '    if (dd && dd.nodeType) b.appendChild(dd); else b.textContent = dd == null ? "—" : String(dd);',
  '    return [a, b];',
  '  }',
  '  function renderOverview(){',
  '    var c = STATE.cfg || {};',
  '    var box = el("ovList");',
  '    box.textContent = "";',
  '    var items = [',
  '      ["KV 绑定", c.kv_bound ? "已绑定" : "未绑定（只能改环境变量）"],',
  '      ["配置来源", c.source || "—"],',
  '      ["默认上游基址", c.upstream_base || "（未配置）"],',
  '      ["默认上游密钥", c.upstream_key_configured ? c.upstream_key_fingerprint : "（未配置）"],',
  '      ["默认模型", c.model_id || "（未设置）"],',
  '      ["全局门禁指纹", c.gate_fingerprint || "（未配置）"],',
  '      ["管理口令指纹", c.admin_fingerprint || "（未配置）"],',
  '      ["专属密钥", (STATE.keys.length || 0) + " 把" + (STATE.def ? "，默认 " + (STATE.keys.filter(function(k){ return k.id === STATE.def; })[0] || {}).name : "")],',
  '    ];',
  '    items.forEach(function(it){ row(it[0], it[1]).forEach(function(n){ box.appendChild(n); }); });',
  '    var lines = [',
  '      "上游基址    : " + (c.upstream_base || "（未配置）"),',
  '      "上游密钥    : " + (c.upstream_key_configured ? c.upstream_key_fingerprint : "（未配置）"),',
  '      "默认模型    : " + (c.model_id || "（未设置）"),',
  '      "门禁指纹    : " + (c.gate_fingerprint || "（未配置）"),',
  '      "专属密钥数  : " + (STATE.keys.length || 0),',
  '    ];',
  '    setLog(lines.join("\\n"));',
  '  }',
  '  function cell(tr, text, cls){',
  '    var td = document.createElement("td");',
  '    if (cls) td.className = cls;',
  '    td.textContent = text == null ? "" : String(text);',
  '    tr.appendChild(td);',
  '    return td;',
  '  }',
  '  function renderKeys(){',
  '    var box = el("keyList");',
  '    box.textContent = "";',
  '    var arr = STATE.keys || [];',
  '    if (!arr.length) {',
  '      var d = document.createElement("div");',
  '      d.className = "empty";',
  '      d.textContent = "还没有专属密钥。朋友当前用的是「门禁与管理」里的默认上游。";',
  '      box.appendChild(d);',
  '      return;',
  '    }',
  '    var t = document.createElement("table");',
  '    var thead = document.createElement("thead");',
  '    thead.innerHTML = "<tr><th>名称</th><th>上游 / 指纹</th><th>门禁</th><th>状态</th><th>操作</th></tr>";',
  '    t.appendChild(thead);',
  '    var tb = document.createElement("tbody");',
  '    arr.forEach(function(k){',
  '      var tr = document.createElement("tr");',
  '      var tdName = document.createElement("td");',
  '      var nm = document.createElement("div");',
  '      nm.textContent = k.name || k.id;',
  '      tdName.appendChild(nm);',
  '      if (k.id === STATE.def) {',
  '        var pd = document.createElement("span"); pd.className = "pill def"; pd.textContent = "默认"; tdName.appendChild(pd);',
  '      }',
  '      tr.appendChild(tdName);',
  '      var tdUp = document.createElement("td");',
  '      var u1 = document.createElement("div"); u1.className = "mono"; u1.textContent = k.base || "（用默认基址）";',
  '      var u2 = document.createElement("div"); u2.className = "mono fp"; u2.textContent = "key " + (k.key_fingerprint || "—");',
  '      tdUp.appendChild(u1); tdUp.appendChild(u2); tr.appendChild(tdUp);',
  '      cell(tr, k.gate_fingerprint || "（无）", "mono fp");',
  '      var tdS = document.createElement("td");',
  '      var st = document.createElement("span");',
  '      st.className = "pill " + (k.enabled ? "on" : "off");',
  '      st.textContent = k.enabled ? "启用" : "停用";',
  '      tdS.appendChild(st); tr.appendChild(tdS);',
  '      var tdO = document.createElement("td");',
  '      var b1 = document.createElement("button"); b1.className = "sm"; b1.textContent = k.enabled ? "停用" : "启用";',
  '      b1.addEventListener("click", function(){ toggleKey(k); });',
  '      var b2 = document.createElement("button"); b2.className = "sm"; b2.textContent = "设为默认";',
  '      b2.addEventListener("click", function(){ setDefault(k.id); });',
  '      var b3 = document.createElement("button"); b3.className = "sm danger"; b3.textContent = "删除";',
  '      b3.addEventListener("click", function(){ delKey(k); });',
  '      tdO.appendChild(b1); tdO.appendChild(document.createTextNode(" "));',
  '      tdO.appendChild(b2); tdO.appendChild(document.createTextNode(" "));',
  '      tdO.appendChild(b3);',
  '      tr.appendChild(tdO);',
  '      tb.appendChild(tr);',
  '    });',
  '    t.appendChild(tb);',
  '    box.appendChild(t);',
  '  }',
  '  function renderConfig(j){',
  '    if (!j || !j.ok) { setMsg("读取失败：" + ((j && j.error) || "未知错误"), "bad"); return; }',
  '    var c = j.config || {};',
  '    STATE.cfg = c;',
  '    STATE.keys = c.keys || [];',
  '    STATE.def = c.default_key_id || null;',
  '    if (c.upstream_base) el("base").value = c.upstream_base;',
  '    if (c.model_id) el("model").value = c.model_id;',
  '    renderOverview();',
  '    renderKeys();',
  '    var host = location.origin;',
  '    el("hpBase").textContent = host + "/v1";',
  '    setMsg("已读取。密钥不回显，只给指纹。", "ok");',
  '  }',
  '  function reload(){',
  '    return api("/__api/config").then(function(r){ renderConfig(r.j); return r; });',
  '  }',
  '  function load(){',
  '    if (!needToken()) return;',
  '    busy(true); setMsg("读取中…", "dim");',
  '    reload()',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '  function save(){',
  '    if (!needToken()) return;',
  '    var body = {};',
  '    var b = (el("base").value || "").trim();',
  '    var k = (el("key").value || "").trim();',
  '    var m = (el("model").value || "").trim();',
  '    if (b) body.upstream_base = b;',
  '    if (k) body.upstream_key = k;',
  '    if (m) body.model_id = m;',
  '    if (!Object.keys(body).length) { setMsg("没有要保存的内容", "bad"); return; }',
  '    busy(true); setMsg("保存中…", "dim");',
  '    api("/__api/config", { method: "POST", body: body })',
  '      .then(function(r){',
  '        var j = r.j;',
  '        if (j && j.ok) {',
  '          el("key").value = "";',
  '          setMsg("已写入 KV：" + (j.saved || []).join("、"), "ok");',
  '          return reload();',
  '        }',
  '        setMsg("保存失败：" + ((j && j.error) || "未知") + ((j && j.hint) ? "（" + j.hint + "）" : ""), "bad");',
  '      })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '  function saveGate(){',
  '    if (!needToken()) return;',
  '    var g = (el("gate").value || "").trim();',
  '    if (!g) { setMsg("没有要保存的门禁串", "bad"); return; }',
  '    busy(true); setMsg("保存中…", "dim");',
  '    api("/__api/config", { method: "POST", body: { gate_token: g } })',
  '      .then(function(r){',
  '        var j = r.j;',
  '        if (j && j.ok) { el("gate").value = ""; setMsg("门禁串已更新，旧串立即失效", "ok"); return reload(); }',
  '        setMsg("保存失败：" + ((j && j.error) || "未知") + ((j && j.hint) ? "（" + j.hint + "）" : ""), "bad");',
  '      })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '  function saveAdmin(){',
  '    var v = (el("adminNew").value || "").trim();',
  '    if (!v) { setMsg("先填新口令", "bad"); return; }',
  '    if (v.length < 16) { setMsg("新口令至少 16 位", "bad"); return; }',
  '    if (!needToken()) return;',
  '    busy(true); setMsg("保存中…", "dim");',
  '    api("/__api/config", { method: "POST", body: { admin_token: v } })',
  '      .then(function(r){',
  '        var j = r.j;',
  '        if (j && j.ok) {',
  '          el("adm").value = v; el("adminNew").value = ""; remember();',
  '          setMsg("管理口令已更换，当前会话已切换到新口令", "ok");',
  '          return reload();',
  '        }',
  '        setMsg("保存失败：" + ((j && j.error) || "未知") + ((j && j.hint) ? "（" + j.hint + "）" : ""), "bad");',
  '      })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '  function addKey(){',
  '    if (!needToken()) return;',
  '    var body = {',
  '      name: (el("nkName").value || "").trim(),',
  '      base: (el("nkBase").value || "").trim(),',
  '      key: (el("nkKey").value || "").trim(),',
  '      gate: (el("nkGate").value || "").trim(),',
  '      model: (el("nkModel").value || "").trim(),',
  '    };',
  '    busy(true); setMsg("添加中…", "dim");',
  '    api("/__api/keys", { method: "POST", body: body })',
  '      .then(function(r){',
  '        var j = r.j;',
  '        if (j && j.ok) {',
  '          el("nkName").value = ""; el("nkBase").value = ""; el("nkKey").value = ""; el("nkGate").value = ""; el("nkModel").value = "";',
  '          setMsg("已添加密钥：" + ((j.key && j.key.name) || j.key.id), "ok");',
  '          return reload();',
  '        }',
  '        setMsg("添加失败：" + ((j && j.error) || "未知") + ((j && j.hint) ? "（" + j.hint + "）" : ""), "bad");',
  '      })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '  function patchKey(id, patch, note){',
  '    if (!needToken()) return;',
  '    busy(true); setMsg(note + "…", "dim");',
  '    var body = { id: id };',
  '    Object.keys(patch).forEach(function(k){ body[k] = patch[k]; });',
  '    api("/__api/keys", { method: "PUT", body: body })',
  '      .then(function(r){',
  '        var j = r.j;',
  '        if (j && j.ok) { setMsg(note + "完成", "ok"); return reload(); }',
  '        setMsg(note + "失败：" + ((j && j.error) || "未知"), "bad");',
  '      })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '  function toggleKey(k){ patchKey(k.id, { enabled: !k.enabled }, k.enabled ? "停用" : "启用"); }',
  '  function setDefault(id){ patchKey(id, { default: true }, "设为默认"); }',
  '  function delKey(k){',
  '    if (!needToken()) return;',
  '    if (!confirm("删除「" + (k.name || k.id) + "」？用它那串门禁的朋友会立即 401。")) return;',
  '    busy(true); setMsg("删除中…", "dim");',
  '    fetch("/__api/keys?id=" + encodeURIComponent(k.id), { method: "DELETE", headers: head(), cache: "no-store" })',
  '      .then(function(r){ return r.json(); })',
  '      .then(function(j){',
  '        if (j && j.ok) { setMsg("已删除", "ok"); return reload(); }',
  '        setMsg("删除失败：" + ((j && j.error) || "未知"), "bad");',
  '      })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '  function test(){',
  '    if (!needToken()) return;',
  '    busy(true); setMsg("探活中…", "dim");',
  '    api("/__api/test", { method: "POST", body: {} })',
  '      .then(function(r){',
  '        var j = r.j;',
  '        if (j && j.http) {',
  '          setMsg("上游返回 HTTP " + j.http + "，耗时 " + j.ms + "ms", j.ok ? "ok" : "bad");',
  '          setLog((j.target || "") + "\\n\\n" + (j.sample || ""));',
  '        } else {',
  '          setMsg("探活失败：" + ((j && j.error) || "未知") + ((j && j.detail) ? "（" + j.detail + "）" : ""), "bad");',
  '        }',
  '      })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '',
  '  el("bLoad").addEventListener("click", load);',
  '  el("bRefresh").addEventListener("click", load);',
  '  el("bSave").addEventListener("click", save);',
  '  el("bGateSave").addEventListener("click", saveGate);',
  '  el("bAdminSave").addEventListener("click", saveAdmin);',
  '  el("bKeyAdd").addEventListener("click", addKey);',
  '  el("bTest").addEventListener("click", test);',
  '  el("adm").addEventListener("keydown", function(e){ if (e.key === "Enter") load(); });',
  '  tabs();',
  '  restore();',
  '})();',
  '<\\/script>',
  '</body>',
  '</html>',
].join('\n');

/* ─────────────────── 配置 API ─────────────────── */

async function apiConfig(request, env) {
  const admin = await effectiveAdmin(env);
  const given = (request.headers.get('x-admin') || '').trim();
  if (!admin || !timingSafeEqual(given, admin)) {
    return json({ ok: false, error: 'admin_denied' }, 403);
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    const c = await effectiveConfig(env);
    const gate = await effectiveGate(env);
    const keysNow = await loadKeys(env);
    const defNow = ((await kvGet(env, KV.def)) || '').trim();
    return json({
      ok: true,
      config: {
        kv_bound: Boolean(env.GATE_KV),
        source: c.source,
        upstream_base: c.base || null,
        upstream_key_configured: Boolean(c.key),
        upstream_key_fingerprint: fp(c.key),
        model_id: c.model || null,
        gate_fingerprint: fp(gate),
        admin_fingerprint: fp(admin),
        keys_count: keysNow.length,
        default_key_id: defNow || null,
      },
    });
  }

  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!env.GATE_KV) return json({ ok: false, error: 'kv_not_bound' }, 400);

  let payload;
  try {
    payload = await request.json();
  } catch (_) {
    return json({ ok: false, error: 'bad_json' }, 400);
  }
  if (!payload || typeof payload !== 'object') return json({ ok: false, error: 'bad_json' }, 400);

  const saved = [];
  const reqHost = (() => {
    try {
      return new URL(request.url).host;
    } catch (_) {
      return '';
    }
  })();

  // 上游基址
  const rawBase = typeof payload.upstream_base === 'string' ? payload.upstream_base.trim() : '';
  let normBase = '';
  if (rawBase) {
    if (!/^https?:\/\//i.test(rawBase)) {
      return json({ ok: false, error: 'bad_upstream_base', hint: '必须以 http:// 或 https:// 开头' }, 400);
    }
    let u;
    try {
      u = new URL(rawBase);
    } catch (_) {
      return json({ ok: false, error: 'bad_upstream_base', hint: '不是合法 URL' }, 400);
    }
    if (!u.host) return json({ ok: false, error: 'bad_upstream_base', hint: '缺少主机名' }, 400);
    if (reqHost && u.host === reqHost) {
      return json({ ok: false, error: 'self_loop', hint: '上游不能指向本服务自身' }, 400);
    }
    normBase = rawBase.replace(/\/+$/, '');
  }

  // 上游密钥
  const rawKey = typeof payload.upstream_key === 'string' ? payload.upstream_key.trim() : '';
  if (rawKey && (rawKey.length < 8 || /\s/.test(rawKey))) {
    return json({ ok: false, error: 'bad_upstream_key', hint: '至少 8 位且不含空格' }, 400);
  }

  // 默认模型
  const rawModel = typeof payload.model_id === 'string' ? payload.model_id.trim() : '';
  if (rawModel && rawModel.length > 128) {
    return json({ ok: false, error: 'bad_model_id', hint: '长度超过 128' }, 400);
  }

  // 门禁串
  const rawGate = typeof payload.gate_token === 'string' ? payload.gate_token.trim() : '';
  if (rawGate && (rawGate.length < 16 || /\s/.test(rawGate))) {
    return json({ ok: false, error: 'gate_token_too_short', min: 16, hint: '至少 16 位且不含空格' }, 400);
  }

  // 管理口令
  const rawAdmin = typeof payload.admin_token === 'string' ? payload.admin_token.trim() : '';
  if (rawAdmin && (rawAdmin.length < 16 || /\s/.test(rawAdmin))) {
    return json({ ok: false, error: 'admin_token_too_short', min: 16, hint: '至少 16 位且不含空格' }, 400);
  }

  try {
    if (normBase) {
      await env.GATE_KV.put(KV.base, normBase);
      saved.push('upstream_base');
    }
    if (rawKey) {
      await env.GATE_KV.put(KV.key, rawKey);
      saved.push('upstream_key');
    }
    if (rawModel) {
      await env.GATE_KV.put(KV.model, rawModel);
      saved.push('model_id');
    }
    if (rawGate) {
      await env.GATE_KV.put(KV.gate, rawGate);
      saved.push('gate_token');
    }
    if (rawAdmin) {
      await env.GATE_KV.put(KV.admin, rawAdmin);
      saved.push('admin_token');
    }
  } catch (e) {
    return json({ ok: false, error: 'kv_write_failed', detail: String(e && e.message ? e.message : e) }, 500);
  }

  if (!saved.length) return json({ ok: false, error: 'nothing_to_save' }, 400);

  const c = await effectiveConfig(env);
  const gate = await effectiveGate(env);
  const nextAdmin = await effectiveAdmin(env);
  const keysNow = await loadKeys(env);
  const defNow = ((await kvGet(env, KV.def)) || '').trim();
  return json({
    ok: true,
    saved,
    config: {
      kv_bound: true,
      source: c.source,
      upstream_base: c.base || null,
      upstream_key_configured: Boolean(c.key),
      upstream_key_fingerprint: fp(c.key),
      model_id: c.model || null,
      gate_fingerprint: fp(gate),
      admin_fingerprint: fp(nextAdmin),
      keys_count: keysNow.length,
      default_key_id: defNow || null,
    },
  });
}

async function apiTest(request, env) {
  const admin = await effectiveAdmin(env);
  const given = (request.headers.get('x-admin') || '').trim();
  if (!admin || !timingSafeEqual(given, admin)) {
    return json({ ok: false, error: 'admin_denied' }, 403);
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

  let payload = {};
  try {
    payload = (await request.json()) || {};
  } catch (_) {
    payload = {};
  }

  const stored = await effectiveConfig(env);
  const slotId = typeof payload.key_id === 'string' ? payload.key_id.trim() : '';
  let slotCfg = null;
  if (slotId) {
    const slotAll = await loadKeys(env);
    const hit = slotAll.find((x) => x && x.id === slotId);
    if (!hit) return json({ ok: false, error: 'key_not_found' }, 404);
    slotCfg = hit;
  }
  const base = (typeof payload.upstream_base === 'string' && payload.upstream_base.trim()
    ? payload.upstream_base.trim()
    : slotCfg && slotCfg.base
      ? slotCfg.base
      : stored.base
  ).replace(/\/+$/, '');
  const key = typeof payload.upstream_key === 'string' && payload.upstream_key.trim()
    ? payload.upstream_key.trim()
    : slotCfg && slotCfg.key
      ? slotCfg.key
      : stored.key;

  if (!base) return json({ ok: false, error: 'upstream_base_missing', hint: '先填上游基址' }, 400);
  if (!key) return json({ ok: false, error: 'upstream_key_missing', hint: '先填上游密钥' }, 400);

  const target = base + '/models';
  const t0 = Date.now();
  try {
    const res = await fetch(target, {
      method: 'GET',
      headers: {
        authorization: 'Bearer ' + key,
        'x-api-key': key,
        accept: 'application/json',
        'user-agent': 'b-proxy-setup/1.0',
      },
    });
    const text = await res.text();
    return json({
      ok: res.ok,
      http: res.status,
      ms: Date.now() - t0,
      target: base + '/models',
      sample: text.slice(0, 400),
    });
  } catch (e) {
    return json(
      {
        ok: false,
        error: 'upstream_fetch_failed',
        detail: String(e && e.message ? e.message : e),
        ms: Date.now() - t0,
        target: base + '/models',
      },
      502
    );
  }
}

/* ─────────────────── 主入口 ─────────────────── */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // —— CORS 预检 ——
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    // —— 配置台页面：不鉴权，但本身不含任何配置信息 ——
    if (path === '/__setup') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json({ ok: false, error: 'method_not_allowed' }, 405);
      }
      return html(SETUP_HTML);
    }

    // —— 配置 API ——
    if (path === '/__api/config') {
      return apiConfig(request, env);
    }
    if (path === '/__api/test') {
      return apiTest(request, env);
    }
    // —— 密钥槽管理（自带 x-admin 校验，不过门禁）——
    if (path === '/__api/keys') {
      return apiKeys(request, env);
    }

    // —— 探针：不消耗上游额度 ——
    if (path === '/__ping') {
      const gate = await effectiveGate(env);
      const cfg = await effectiveConfig(env);
      const keysNow = await loadKeys(env);
      const defNow = ((await kvGet(env, KV.def)) || '').trim();
      return json({
        ok: true,
        service: 'b-proxy',
        upstream_configured: Boolean(cfg.base),
        upstream_key_configured: Boolean(cfg.key),
        model_id: cfg.model || null,
        config_source: cfg.source,
        gate_source: env.GATE_KV ? 'kv-or-env' : 'env',
        gate_fingerprint: gate ? gate.slice(0, 4) + '***' + gate.slice(-2) : null,
        setup_page: '/__setup',
        keys_count: keysNow.length,
        default_key_id: defNow || null,
        ts: new Date().toISOString(),
      });
    }

    // —— 管理：热轮换门禁串 ——
    if (path === '/__admin/rotate') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
      const admin = await effectiveAdmin(env);
      const given = (request.headers.get('x-admin') || '').trim();
      if (!admin || !timingSafeEqual(given, admin)) {
        return json({ ok: false, error: 'admin_denied' }, 403);
      }
      if (!env.GATE_KV) return json({ ok: false, error: 'kv_not_bound' }, 400);
      let payload;
      try {
        payload = await request.json();
      } catch (_) {
        return json({ ok: false, error: 'bad_json' }, 400);
      }
      const next = (payload && payload.gate_token) || '';
      if (typeof next !== 'string' || next.length < 16) {
        return json({ ok: false, error: 'gate_token_too_short', min: 16 }, 400);
      }
      await env.GATE_KV.put(KV.gate, next);
      return json({ ok: true, rotated: true, fingerprint: next.slice(0, 4) + '***' + next.slice(-2) });
    }

    // —— 门禁 + 上游选择（密钥槽优先，全局串走默认槽）——
    const gate = await effectiveGate(env);
    const slots = await loadKeys(env);
    const activeSlots = slots.filter((s) => s && s.enabled !== false && s.key);
    const candidates = presentedTokens(request);
    const slotHit = activeSlots.find(
      (s) => s.gate && candidates.some((t) => timingSafeEqual(t, s.gate))
    );
    const gateHit = Boolean(gate) && candidates.some((t) => timingSafeEqual(t, gate));
    if (!slotHit && !gateHit) {
      if (!gate && activeSlots.length === 0) {
        return json({ ok: false, error: 'server_not_configured', hint: 'GATE_TOKEN missing' }, 500);
      }
      if (candidates.length === 0) {
        return json(
          { ok: false, error: 'unauthorized', format: 'Authorization: Bearer <token> 或 ?token=<token>' },
          401,
          { 'www-authenticate': 'Bearer realm="b-proxy"' }
        );
      }
      return json({ ok: false, error: 'unauthorized' }, 401);
    }
    // —— 上游配置（槽命中 → 默认槽 → 全局 KV/env）——
    let cfg;
    if (slotHit) {
      cfg = { base: slotHit.base || '', key: slotHit.key, model: slotHit.model || '', source: 'key_slot' };
    } else {
      const defId = ((await kvGet(env, KV.def)) || '').trim();
      const defSlot = defId ? activeSlots.find((s) => s.id === defId) : null;
      if (defSlot) {
        cfg = { base: defSlot.base || '', key: defSlot.key, model: defSlot.model || '', source: 'default_key' };
      } else {
        cfg = await effectiveConfig(env);
      }
    }
    const base = cfg.base;
    if (!base) return json({ ok: false, error: 'server_not_configured', hint: 'UPSTREAM_BASE missing' }, 500);
    if (!cfg.key) return json({ ok: false, error: 'server_not_configured', hint: 'UPSTREAM_KEY missing' }, 500);

    // 拼接：/v1/chat/completions -> base + /chat/completions（base 已含 /v1）
    // 若客户端不带 /v1 前缀，也兼容：原样拼
    let rest = path;
    if (rest.startsWith('/v1/')) rest = rest.slice(3); // 去掉 "/v1"，保留 "/chat/..."
    else if (rest === '/v1') rest = '';
    // 剔除 token/key 查询参数后清洗残留分隔符：?a=1&token=X&b=2 -> ?a=1&b=2
    const qs = url.search
      .replace(/([?&])(token|key)=[^&]*/g, '')
      .replace(/^&/, '?')
      .replace(/\?&/, '?')
      .replace(/[?&]+$/, '');
    const target = base + rest + qs;

    // —— 请求头清洗 + 注入 ——
    const headers = new Headers();
    for (const [k, v] of request.headers) {
      if (!STRIP_REQ.has(k.toLowerCase())) headers.set(k, v);
    }
    headers.set('authorization', 'Bearer ' + cfg.key);
    headers.set('x-api-key', cfg.key); // 兼容 Anthropic 风格上游
    headers.delete('accept-encoding');

    const hasBody = !(request.method === 'GET' || request.method === 'HEAD');
    const init = {
      method: request.method,
      headers,
      redirect: 'follow',
    };
    if (hasBody) {
      init.body = request.body;
      if (request.body) init.duplex = 'half';
    }

    let up;
    try {
      up = await fetch(target, init);
    } catch (e) {
      return json(
        {
          ok: false,
          error: 'upstream_fetch_failed',
          detail: String(e && e.message ? e.message : e),
          target_host: new URL(base).host,
        },
        502
      );
    }

    // —— 响应头清洗，body 直挂不解析 ——
    const out = new Headers();
    for (const [k, v] of up.headers) {
      if (!STRIP_RESP.includes(k.toLowerCase())) out.set(k, v);
    }
    for (const [k, v] of Object.entries(CORS)) out.set(k, v);
    out.set('x-b-proxy', 'hit');
    out.set('cache-control', 'no-cache');
    // SSE 必须显式声明，避免中间层攒包
    const ct = up.headers.get('content-type') || '';
    if (ct.includes('text/event-stream')) {
      out.set('content-type', 'text/event-stream; charset=utf-8');
      out.set('x-accel-buffering', 'no');
    }

    return new Response(up.body, {
      status: up.status,
      statusText: up.statusText,
      headers: out,
    });
  },
};