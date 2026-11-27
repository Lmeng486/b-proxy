#!/usr/bin/env node
/**
 * tests/local_e2e.mjs —— b-proxy 离线端到端自测
 *
 * 目的：把「逻辑正确」与「上游可用」拆成两个独立结论。
 *       本脚本不需要真实上游、不需要 Cloudflare 账号、不需要外网，
 *       只在本机起一个 mock 上游，直接调用 src/index.js 的 fetch 入口。
 *
 * 覆盖：
 *   1. 探针 /__ping 字段与门禁指纹
 *   2. 门禁三种取值位置（Authorization / x-api-key / ?token=）
 *   3. 请求头清洗：客户端 Authorization 被剥、CF 头被剥、上游只看到真密钥
 *   4. 路径拼接：/v1/xxx -> base + /xxx（base 含 /v1 不重复）
 *   5. SSE 流式不攒包：逐块到达，用时间戳判定
 *   6. 响应头：content-length/content-encoding 被剥，SSE 声明 x-accel-buffering: no
 *   7. CORS 预检三头齐全
 *   8. 管理端点 /__admin/rotate 五个错误码 + 成功轮换 + 新旧门禁切换
 *
 * 用法：node tests/local_e2e.mjs
 * 退出码：0 全过，1 有失败
 */

import http from 'node:http';
import worker from '../src/index.js';

let pass = 0;
let fail = 0;
const ok = (m) => { pass++; console.log(`  PASS  ${m}`); };
const no = (m) => { fail++; console.log(`  FAIL  ${m}`); };
const expect = (cond, m) => (cond ? ok(m) : no(m));
const say = (m) => console.log(`\n== ${m} ==`);

/* ───────────────────────── mock 上游 ───────────────────────── */

const UPSTREAM_KEY = 'sk-upstream-real-never-printed';
const GATE = 'GATE-0123456789abcdef-XYZ';
const ADMIN = 'ADMIN-0123456789abcdef-XYZ';

let lastReq = null;

const SSE_CHUNKS = 4;
const SSE_GAP_MS = 250;

const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  lastReq = {
    method: req.method,
    url: req.url,
    headers: { ...req.headers },
    bodyLen: Buffer.concat(chunks).length,
  };

  const path = req.url.split('?')[0];

  if (path.endsWith('/chat/completions')) {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    for (let i = 1; i <= SSE_CHUNKS; i++) {
      res.write(`data: {"choices":[{"delta":{"content":"${i} "}}]}\n\n`);
      await new Promise((r) => setTimeout(r, SSE_GAP_MS));
    }
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  if (path.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model-1' }] }));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"upstream_not_found"}');
});

/* ───────────────────────── 内存 KV ───────────────────────── */

function makeKV(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    _dump() { return Object.fromEntries(m); },
  };
}

/* ───────────────────────── 工具 ───────────────────────── */

const BASE = 'http://b.local';

function mkReq(path, opt = {}) {
  const headers = new Headers(opt.headers || {});
  const init = { method: opt.method || 'GET', headers };
  if (opt.body !== undefined) {
    init.body = typeof opt.body === 'string' ? opt.body : JSON.stringify(opt.body);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  }
  return new Request(BASE + path, init);
}

async function call(env, path, opt = {}) {
  const res = await worker.fetch(mkReq(path, opt), env, {});
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

/* ───────────────────────── 主流程 ───────────────────────── */

async function main() {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const upBase = `http://127.0.0.1:${upPort}/v1`;

  const kv = makeKV({ gate_token: GATE });
  const env = {
    UPSTREAM_BASE: upBase,
    UPSTREAM_KEY,
    GATE_TOKEN: 'ENV-GATE-OSOLE-DOVREBBE-VINCERE', // KV 应覆盖它
    ADMIN_TOKEN: ADMIN,
    GATE_KV: kv,
  };

  /* 1. 探针 */
  say('1/8 探针 /__ping');
  {
    const r = await call(env, '/__ping');
    expect(r.status === 200, `/__ping HTTP 200（实际 ${r.status}）`);
    expect(r.json?.ok === true, 'ok=true');
    expect(r.json?.service === 'b-proxy', 'service=b-proxy');
    expect(r.json?.upstream_configured === true, 'upstream_configured=true');
    expect(r.json?.upstream_key_configured === true, 'upstream_key_configured=true');
    expect(r.json?.gate_source === 'kv-or-env', 'gate_source=kv-or-env');
    const fp = GATE.slice(0, 4) + '***' + GATE.slice(-2);
    expect(r.json?.gate_fingerprint === fp, `gate_fingerprint 只露首4末2（${r.json?.gate_fingerprint}）`);
    expect(!r.text.includes(GATE), '探针响应不含门禁串明文');
    expect(!r.text.includes(UPSTREAM_KEY), '探针响应不含上游密钥');
  }

  /* 2. 门禁三处取值 */
  say('2/8 门禁：三处取值位置 + 拒绝');
  {
    let r = await call(env, '/v1/models');
    expect(r.status === 401, `无凭据 401（实际 ${r.status}）`);
    expect(r.json?.error === 'unauthorized', 'error=unauthorized');
    expect(Boolean(r.headers.get('www-authenticate')), '带 www-authenticate 挑战头');

    r = await call(env, '/v1/models', { headers: { authorization: 'Bearer wrong-token-xxxxxxxx' } });
    expect(r.status === 401, `错门禁 401（实际 ${r.status}）`);

    r = await call(env, '/v1/models', { headers: { authorization: `Bearer ${GATE}` } });
    expect(r.status === 200, `Authorization: Bearer 通过（实际 ${r.status}）`);

    r = await call(env, '/v1/models', { headers: { 'x-api-key': GATE } });
    expect(r.status === 200, `x-api-key 通过（实际 ${r.status}）`);

    r = await call(env, `/v1/models?token=${encodeURIComponent(GATE)}`);
    expect(r.status === 200, `?token= 通过（实际 ${r.status}）`);
  }

  /* 3. 请求头清洗 */
  say('3/8 请求头清洗与密钥注入');
  {
    lastReq = null;
    const r = await call(env, '/v1/models', {
      headers: {
        authorization: `Bearer ${GATE}`,
        'cf-connecting-ip': '203.0.113.9',
        'x-forwarded-for': '203.0.113.9',
        'cf-ray': 'deadbeef-HKG',
        'x-real-ip': '203.0.113.9',
        'user-agent': 'curl/8.5.0',
        accept: 'application/json',
      },
    });
    expect(r.status === 200, '放行后上游返回 200');
    expect(r.json?.data?.[0]?.id === 'mock-model-1', '拿到上游 JSON 原样回转');
    expect(lastReq?.headers.authorization === `Bearer ${UPSTREAM_KEY}`, '上游收到的 authorization 已被替换为真密钥');
    expect(lastReq?.headers['x-api-key'] === UPSTREAM_KEY, '同时注入 x-api-key（兼容 Anthropic 风格）');
    expect(!lastReq?.headers['cf-connecting-ip'], 'cf-connecting-ip 已剥离');
    expect(!lastReq?.headers['x-forwarded-for'], 'x-forwarded-for 已剥离');
    expect(!lastReq?.headers['cf-ray'], 'cf-ray 已剥离');
    expect(!lastReq?.headers['x-real-ip'], 'x-real-ip 已剥离');
    expect(lastReq?.headers['user-agent'] === 'curl/8.5.0', '无关头原样保留（user-agent）');
    expect(lastReq?.headers['accept'] === 'application/json', '无关头原样保留（accept）');
  }

  /* 4. 路径拼接 */
  say('4/8 路径拼接：/v1 前缀不重复');
  {
    lastReq = null;
    await call(env, '/v1/models', { headers: { authorization: `Bearer ${GATE}` } });
    expect(lastReq?.url === '/v1/models', `上游收到 /v1/models（实际 ${lastReq?.url}）`);

    lastReq = null;
    await call(env, '/models', { headers: { authorization: `Bearer ${GATE}` } });
    expect(lastReq?.url === '/v1/models', `客户端不带 /v1 也拼成 /v1/models（实际 ${lastReq?.url}）`);

    lastReq = null;
    await call(env, `/v1/models?token=${encodeURIComponent(GATE)}&page=2`, {
      headers: { authorization: `Bearer ${GATE}` },
    });
    expect(lastReq?.url === '/v1/models?page=2', `门禁查询参数被剔除，业务参数保留（实际 ${lastReq?.url}）`);
    lastReq = null;
    await call(env, `/v1/models?page=2&token=${encodeURIComponent(GATE)}`, {
      headers: { authorization: `Bearer ${GATE}` },
    });
    expect(lastReq?.url === '/v1/models?page=2', `门禁参数在尾部时也被剔除（实际 ${lastReq?.url}）`);
    expect(!lastReq?.url.includes(GATE), '上游 URL 不含门禁串');
  }

  /* 5. SSE 流式不攒包 */
  say('5/8 SSE 流式：逐块到达判定');
  {
    const t0 = Date.now();
    const res = await worker.fetch(
      mkReq('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${GATE}`, 'content-type': 'application/json' },
        body: { model: 'mock-model-1', stream: true, messages: [{ role: 'user', content: 'count' }] },
      }),
      env,
      {}
    );
    expect(res.status === 200, `流式 HTTP 200（实际 ${res.status}）`);
    expect(
      (res.headers.get('content-type') || '').includes('text/event-stream'),
      `content-type 为 text/event-stream（${res.headers.get('content-type')}）`
    );
    expect(res.headers.get('x-accel-buffering') === 'no', 'x-accel-buffering: no');
    expect(res.headers.get('x-b-proxy') === 'hit', 'x-b-proxy: hit（证明命中本代理）');
    expect(res.headers.get('cache-control') === 'no-cache', 'cache-control: no-cache');
    expect(!res.headers.get('content-length'), 'content-length 已剥离');
    expect(!res.headers.get('content-encoding'), 'content-encoding 已剥离');
    expect(res.headers.get('access-control-allow-origin') === '*', '透传响应也带 CORS');

    const stamps = [];
    const texts = [];
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      stamps.push(Date.now() - t0);
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const L of lines) if (L.startsWith('data:')) texts.push(L.slice(5).trim());
    }
    const dataLines = texts.filter((t) => t && t !== '[DONE]');
    expect(dataLines.length === SSE_CHUNKS, `收到 ${SSE_CHUNKS} 条 data 行（实际 ${dataLines.length}）`);
    expect(texts.includes('[DONE]'), '收到 data: [DONE] 终止帧');
    expect(stamps.length >= 2, `至少两次可观测到达（实际 ${stamps.length} 次读取）`);
    const spread = stamps[stamps.length - 1] - stamps[0];
    const minSpread = (SSE_CHUNKS - 1) * SSE_GAP_MS * 0.5;
    expect(
      spread >= minSpread,
      `到达时间跨度 ${spread}ms ≥ ${minSpread}ms（未被攒包；上游间隔 ${SSE_GAP_MS}ms）`
    );
  }

  /* 6. CORS 预检 */
  say('6/8 CORS 预检');
  {
    const res = await worker.fetch(mkReq('/v1/messages', { method: 'OPTIONS' }), env, {});
    expect(res.status === 204, `OPTIONS 204（实际 ${res.status}）`);
    expect(res.headers.get('access-control-allow-origin') === '*', 'allow-origin: *');
    expect(
      (res.headers.get('access-control-allow-headers') || '').includes('anthropic-version'),
      'allow-headers 含 anthropic-version'
    );
    expect(
      (res.headers.get('access-control-allow-methods') || '').includes('POST'),
      'allow-methods 含 POST'
    );
  }

  /* 7. 缺配置的降级 */
  say('7/8 缺配置时的错误码');
  {
    let r = await call({ ...env, UPSTREAM_KEY: '' }, '/v1/models', {
      headers: { authorization: `Bearer ${GATE}` },
    });
    expect(r.status === 500 && r.json?.hint === 'UPSTREAM_KEY missing', `缺 UPSTREAM_KEY → 500 明确提示（${r.json?.hint}）`);

    r = await call({ ...env, UPSTREAM_BASE: '' }, '/v1/models', {
      headers: { authorization: `Bearer ${GATE}` },
    });
    expect(r.status === 500 && r.json?.hint === 'UPSTREAM_BASE missing', `缺 UPSTREAM_BASE → 500 明确提示（${r.json?.hint}）`);

    r = await call({ ...env, GATE_TOKEN: '', GATE_KV: undefined }, '/v1/models');
    expect(r.status === 500 && r.json?.hint === 'GATE_TOKEN missing', `缺门禁 → 500 明确提示（${r.json?.hint}）`);

    // 门禁串过短（<8）时 KV 值应被视为无效并回落环境变量
    const kvShort = makeKV({ gate_token: 'short' });
    r = await call({ ...env, GATE_KV: kvShort, GATE_TOKEN: GATE }, '/v1/models', {
      headers: { authorization: `Bearer ${GATE}` },
    });
    expect(r.status === 200, 'KV 值过短（<8）时回落到环境变量 GATE_TOKEN');
  }

  /* 8. 管理端点全错误码 + 轮换 */
  say('8/8 管理端点 /__admin/rotate');
  {
    let r = await call(env, '/__admin/rotate', { method: 'GET', headers: { 'x-admin': ADMIN } });
    expect(r.status === 405 && r.json?.error === 'method_not_allowed', `非 POST → 405 method_not_allowed（${r.status}/${r.json?.error}）`);

    r = await call(env, '/__admin/rotate', { method: 'POST', body: { gate_token: 'x'.repeat(20) } });
    expect(r.status === 403 && r.json?.error === 'admin_denied', `无 x-admin → 403 admin_denied（${r.status}/${r.json?.error}）`);

    r = await call(env, '/__admin/rotate', {
      method: 'POST',
      headers: { 'x-admin': 'nope' },
      body: { gate_token: 'x'.repeat(20) },
    });
    expect(r.status === 403 && r.json?.error === 'admin_denied', `错 x-admin → 403 admin_denied（${r.status}/${r.json?.error}）`);

    r = await call({ ...env, GATE_KV: undefined }, '/__admin/rotate', {
      method: 'POST',
      headers: { 'x-admin': ADMIN },
      body: { gate_token: 'x'.repeat(20) },
    });
    expect(r.status === 400 && r.json?.error === 'kv_not_bound', `未绑 KV → 400 kv_not_bound（${r.status}/${r.json?.error}）`);

    const raw = await worker.fetch(
      new Request(BASE + '/__admin/rotate', {
        method: 'POST',
        headers: new Headers({ 'x-admin': ADMIN, 'content-type': 'application/json' }),
        body: 'not-json{{{',
      }),
      env,
      {}
    );
    const rawJson = JSON.parse(await raw.text());
    expect(raw.status === 400 && rawJson.error === 'bad_json', `非法 JSON → 400 bad_json（${raw.status}/${rawJson.error}）`);

    r = await call(env, '/__admin/rotate', {
      method: 'POST',
      headers: { 'x-admin': ADMIN },
      body: { gate_token: 'too-short' },
    });
    expect(
      r.status === 400 && r.json?.error === 'gate_token_too_short' && r.json?.min === 16,
      `门禁 <16 位 → 400 gate_token_too_short min:16（${r.status}/${r.json?.error}/${r.json?.min}）`
    );

    // 成功轮换
    const NEW_GATE = 'GATE-NEW-0123456789abcdef-QQQ';
    r = await call(env, '/__admin/rotate', {
      method: 'POST',
      headers: { 'x-admin': ADMIN },
      body: { gate_token: NEW_GATE },
    });
    expect(r.status === 200 && r.json?.rotated === true, `正确轮换 → 200 rotated:true（${r.status}）`);
    expect(
      r.json?.fingerprint === NEW_GATE.slice(0, 4) + '***' + NEW_GATE.slice(-2),
      `返回新指纹（${r.json?.fingerprint}）`
    );
    expect(kv._dump().gate_token === NEW_GATE, 'KV 内 gate_token 已真实改写');
    expect(!r.text.includes(NEW_GATE), '轮换响应不含新门禁明文');

    // 新旧门禁切换
    r = await call(env, '/v1/models', { headers: { authorization: `Bearer ${GATE}` } });
    expect(r.status === 401, `旧门禁立即失效（${r.status}）`);
    r = await call(env, '/v1/models', { headers: { authorization: `Bearer ${NEW_GATE}` } });
    expect(r.status === 200, `新门禁立即生效（${r.status}）`);

    // 幂等：同一串再轮一次，指纹不变
    // 注意：首次轮换的响应体已被上面两次 /v1/models 调用覆盖，这里用 NEW_GATE 自身重算指纹作期望值
    const r2 = await call(env, '/__admin/rotate', {
      method: 'POST',
      headers: { 'x-admin': ADMIN },
      body: { gate_token: NEW_GATE },
    });
    expect(r2.status === 200 && r2.json?.rotated === true, `重复轮换仍 200（${r2.status}）`);
    expect(
      r2.json?.fingerprint === NEW_GATE.slice(0, 4) + '***' + NEW_GATE.slice(-2),
      `同一串重复轮换幂等（指纹不变，${r2.json?.fingerprint}）`
    );
    expect(kv._dump().gate_token === NEW_GATE, '重复轮换后 KV 值仍为新串');
  }

  /* 汇总 */
  say('汇总');
  console.log(`  PASS=${pass}  FAIL=${fail}`);
  return fail === 0 ? 0 : 1;
}

main()
  .then((code) => {
    upstream.close();
    process.exit(code);
  })
  .catch((e) => {
    console.error('运行异常:', e);
    upstream.close();
    process.exit(1);
  });