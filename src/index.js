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

/* ─────────────────── 配置台页面（自包含，无外链） ─────────────────── */

const SETUP_HTML = [
  '<!doctype html>',
  '<html lang="zh-CN">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<meta name="robots" content="noindex,nofollow">',
  '<title>B 站 · 配置台</title>',
  '<style>',
  ':root{color-scheme:light dark}',
  '*{box-sizing:border-box}',
  'body{margin:0;padding:20px;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC","Microsoft YaHei",sans-serif;max-width:640px;margin:0 auto;background:#0f1115;color:#e6e8ee}',
  'h1{font-size:20px;margin:0 0 4px}',
  '.sub{margin:0 0 18px;color:#8b93a7;font-size:13px}',
  'fieldset{border:1px solid #2a2f3a;border-radius:10px;padding:14px;margin:0 0 14px;background:#151922}',
  'legend{padding:0 6px;color:#8b93a7;font-size:12px}',
  'label{display:block;margin:0 0 12px}',
  'label:last-child{margin-bottom:0}',
  '.lbl{display:block;font-size:12px;color:#9aa3b8;margin-bottom:5px}',
  'input{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #2f3644;background:#0d1017;color:#e6e8ee;font:14px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
  'input:focus{outline:none;border-color:#4b8bff}',
  '.row{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0 0}',
  'button{flex:1 1 130px;padding:10px 14px;border-radius:8px;border:1px solid #2f3644;background:#1c2230;color:#e6e8ee;font-size:14px;cursor:pointer}',
  'button:hover{background:#232b3b}',
  'button:disabled{opacity:.5;cursor:not-allowed}',
  'button.pri{background:#2f6bff;border-color:#2f6bff;color:#fff}',
  'button.pri:hover{background:#3f78ff}',
  '#msg{margin:12px 0 0;font-size:13px;min-height:20px;white-space:pre-wrap;word-break:break-all}',
  '.ok{color:#4ade80}.bad{color:#f87171}.dim{color:#8b93a7}',
  'pre{margin:12px 0 0;padding:12px;border-radius:8px;background:#0b0e14;border:1px solid #222836;color:#9aa3b8;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;overflow:auto;max-height:320px}',
  '.hint{font-size:12px;color:#7b8398;margin:4px 0 0}',
  '.fp{font-family:ui-monospace,Menlo,monospace;color:#c8d0e4}',
  '</style>',
  '</head>',
  '<body>',
  '<h1>B 站 · 配置台</h1>',
  '<p class="sub">在这里填上游，填完直接生效。密钥只进服务端 KV，页面只回显指纹。</p>',
  '',
  '<fieldset>',
  '<legend>第 1 步 · 验明身份</legend>',
  '<label><span class="lbl">管理口令 ADMIN_TOKEN（浏览器关闭即忘）</span>',
  '<input id="adm" type="password" autocomplete="off" placeholder="输入 ADMIN_TOKEN"></label>',
  '<div class="row"><button id="bLoad">读取当前配置</button></div>',
  '</fieldset>',
  '',
  '<fieldset>',
  '<legend>第 2 步 · 填写上游</legend>',
  '<label><span class="lbl">UPSTREAM_BASE · 上游基址</span>',
  '<input id="base" type="text" autocomplete="off" spellcheck="false" placeholder="https://a.example.com/v1">',
  '<span class="hint">必须 http:// 或 https:// 开头；不要带尾斜杠；通常是含 /v1 的前缀</span></label>',
  '<label><span class="lbl">UPSTREAM_KEY · 上游密钥（留空表示不改动）</span>',
  '<input id="key" type="password" autocomplete="off" spellcheck="false" placeholder="sk-..."></label>',
  '<label><span class="lbl">MODEL_ID · 默认模型（可选，仅记录）</span>',
  '<input id="model" type="text" autocomplete="off" spellcheck="false" placeholder="gpt-4o-mini"></label>',
  '<label><span class="lbl">GATE_TOKEN · 门禁串（留空表示不改动，至少 16 位）</span>',
  '<input id="gate" type="password" autocomplete="off" spellcheck="false" placeholder="发给朋友的那串">',
  '<span class="hint">改完记得同步告诉朋友，旧串立即失效</span></label>',
  '',
  '<div class="row">',
  '<button id="bSave" class="pri">保存到 KV</button>',
  '<button id="bTest">向上游探活</button>',
  '</div>',
  '<p id="msg"></p>',
  '<pre id="log">等一手上传…先把管理口令填上，点「读取当前配置」。</pre>',
  '</fieldset>',
  '',
  '<p class="sub">页面不回显任何密钥明文，只给指纹。配置文件写在 Cloudflare KV，服务端读取。</p>',
  '',
  '<script>',
  '(function(){',
  '  var MSG = document.getElementById("msg");',
  '  var LOG = document.getElementById("log");',
  '  function setMsg(t, cls){ MSG.textContent = t || ""; MSG.className = cls || ""; }',
  '  function setLog(t){ LOG.textContent = t; }',
  '  function el(id){ return document.getElementById(id); }',
  '  function token(){ return (el("adm").value || "").trim(); }',
  '  function remember(){ try { sessionStorage.setItem("b_admin", token()); } catch(e){} }',
  '  function restore(){ try { var v = sessionStorage.getItem("b_admin"); if (v) el("adm").value = v; } catch(e){} }',
  '  function head(){ return { "x-admin": token(), "content-type": "application/json" }; }',
  '  function busy(v){ ["bLoad","bSave","bTest"].forEach(function(i){ el(i).disabled = !!v; }); }',
  '',
  '  function renderConfig(j){',
  '    if (!j || !j.ok) { setMsg("读取失败：" + ((j && j.error) || "未知错误"), "bad"); return; }',
  '    var c = j.config || {};',
  '    if (c.upstream_base) el("base").value = c.upstream_base;',
  '    if (c.model_id) el("model").value = c.model_id;',
  '    var lines = [];',
  '    lines.push("KV 绑定    : " + (c.kv_bound ? "已绑定" : "未绑定（只能在环境变量里改）"));',
  '    lines.push("配置来源    : " + c.source);',
  '    lines.push("上游基址    : " + (c.upstream_base || "（未配置）"));',
  '    lines.push("上游密钥    : " + (c.upstream_key_configured ? "已配置 " + c.upstream_key_fingerprint : "（未配置）"));',
  '    lines.push("默认模型    : " + (c.model_id || "（未设置）"));',
  '    lines.push("门禁指纹    : " + (c.gate_fingerprint || "（未配置）"));',
  '    setLog(lines.join("\\n"));',
  '    setMsg("已读取。密钥不回显，只给指纹。", "ok");',
  '  }',
  '',
  '  function load(){',
  '    if (!token()) { setMsg("先填管理口令", "bad"); return; }',
  '    remember(); busy(true); setMsg("读取中…", "dim");',
  '    fetch("/__api/config", { headers: head(), cache: "no-store" })',
  '      .then(function(r){ return r.json(); })',
  '      .then(function(j){ renderConfig(j); })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '',
  '  function save(){',
  '    if (!token()) { setMsg("先填管理口令", "bad"); return; }',
  '    var body = {};',
  '    var b = (el("base").value || "").trim();',
  '    var k = (el("key").value || "").trim();',
  '    var m = (el("model").value || "").trim();',
  '    var g = (el("gate").value || "").trim();',
  '    if (b) body.upstream_base = b;',
  '    if (k) body.upstream_key = k;',
  '    if (m) body.model_id = m;',
  '    if (g) body.gate_token = g;',
  '    if (!Object.keys(body).length) { setMsg("没有要保存的内容", "bad"); return; }',
  '    remember(); busy(true); setMsg("保存中…", "dim");',
  '    fetch("/__api/config", { method: "POST", headers: head(), body: JSON.stringify(body) })',
  '      .then(function(r){ return r.json(); })',
  '      .then(function(j){',
  '        if (j && j.ok) {',
  '          el("key").value = ""; el("gate").value = "";',
  '          setMsg("已写入 KV：" + (j.saved || []).join("、"), "ok");',
  '          return fetch("/__api/config", { headers: head(), cache: "no-store" }).then(function(r){ return r.json(); }).then(renderConfig);',
  '        }',
  '        setMsg("保存失败：" + ((j && j.error) || "未知") + ((j && j.hint) ? "（" + j.hint + "）" : ""), "bad");',
  '      })',
  '      .catch(function(e){ setMsg("请求失败：" + e, "bad"); })',
  '      .then(function(){ busy(false); });',
  '  }',
  '',
  '  function test(){',
  '    if (!token()) { setMsg("先填管理口令", "bad"); return; }',
  '    remember(); busy(true); setMsg("探活中…", "dim");',
  '    fetch("/__api/test", { method: "POST", headers: head(), body: "{}" })',
  '      .then(function(r){ return r.json(); })',
  '      .then(function(j){',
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
  '  el("bSave").addEventListener("click", save);',
  '  el("bTest").addEventListener("click", test);',
  '  el("adm").addEventListener("keydown", function(e){ if (e.key === "Enter") load(); });',
  '  restore();',
  '})();',
  '<\/script>',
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
  const base = (typeof payload.upstream_base === 'string' && payload.upstream_base.trim()
    ? payload.upstream_base.trim()
    : stored.base
  ).replace(/\/+$/, '');
  const key = typeof payload.upstream_key === 'string' && payload.upstream_key.trim()
    ? payload.upstream_key.trim()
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

    // —— 探针：不消耗上游额度 ——
    if (path === '/__ping') {
      const gate = await effectiveGate(env);
      const cfg = await effectiveConfig(env);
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

    // —— 门禁 ——
    const gate = await effectiveGate(env);
    if (!gate) {
      return json({ ok: false, error: 'server_not_configured', hint: 'GATE_TOKEN missing' }, 500);
    }
    const candidates = presentedTokens(request);
    const passed = candidates.some((t) => timingSafeEqual(t, gate));
    if (!passed) {
      if (candidates.length === 0) {
        return json(
          { ok: false, error: 'unauthorized', format: 'Authorization: Bearer <token> 或 ?token=<token>' },
          401,
          { 'www-authenticate': 'Bearer realm="b-proxy"' }
        );
      }
      return json({ ok: false, error: 'unauthorized' }, 401);
    }

    // —— 上游配置 ——
    const cfg = await effectiveConfig(env);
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