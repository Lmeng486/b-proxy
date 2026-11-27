/**
 * b-proxy —— 极简反向代理 + 密钥注入器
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
 * KV 绑定：
 *   GATE_KV        可选。存在则优先读 gate_token，支持 /__admin/rotate 秒级换串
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
  'access-control-allow-headers': 'authorization, content-type, x-requested-with, anthropic-version, x-api-key',
  'access-control-max-age': '86400',
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });
}

/** 优先 KV，回落环境变量；两类都容忍空值 */
async function effectiveGate(env) {
  if (env.GATE_KV) {
    try {
      const v = await env.GATE_KV.get('gate_token');
      if (v && v.length >= 8) return v;
    } catch (_) {
      /* KV 未绑定或读失败，静默回落 */
    }
  }
  return env.GATE_TOKEN || '';
}

/** 从 Authorization / x-api-key / ?token= 三处取候选串 */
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // —— CORS 预检 ——
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    // —— 探针：不消耗上游额度 ——
    if (path === '/__ping') {
      const gate = await effectiveGate(env);
      return json({
        ok: true,
        service: 'b-proxy',
        upstream_configured: Boolean(env.UPSTREAM_BASE),
        upstream_key_configured: Boolean(env.UPSTREAM_KEY),
        gate_source: env.GATE_KV ? 'kv-or-env' : 'env',
        gate_fingerprint: gate ? gate.slice(0, 4) + '***' + gate.slice(-2) : null,
        ts: new Date().toISOString(),
      });
    }

    // —— 管理：热轮换门禁串 ——
    if (path === '/__admin/rotate') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
      const admin = env.ADMIN_TOKEN || '';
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
      await env.GATE_KV.put('gate_token', next);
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

    // —— 上游基址 ——
    const base = (env.UPSTREAM_BASE || '').replace(/\/+$/, '');
    if (!base) return json({ ok: false, error: 'server_not_configured', hint: 'UPSTREAM_BASE missing' }, 500);
    if (!env.UPSTREAM_KEY) return json({ ok: false, error: 'server_not_configured', hint: 'UPSTREAM_KEY missing' }, 500);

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
    headers.set('authorization', 'Bearer ' + env.UPSTREAM_KEY);
    headers.set('x-api-key', env.UPSTREAM_KEY); // 兼容 Anthropic 风格上游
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
      return json({ ok: false, error: 'upstream_fetch_failed', detail: String(e && e.message ? e.message : e), target_host: new URL(base).host }, 502);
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