#!/usr/bin/env node
/**
 * tests/setup_e2e.mjs —— B 站配置台 / 配置 API 离线端到端自测
 *
 * 覆盖：
 *   1. GET /__setup 返回 HTML，且不含任何明文凭据
 *   2. /__api/config 鉴权：无 x-admin / 错 x-admin → 403
 *   3. GET /__api/config 脱敏返回
 *   4. 写入校验：base 非法、自指、key 过短、gate 过短、admin 过短、空提交
 *   5. 正常写入：KV 真实改写，/__ping 立即反映
 *   6. 写入的上游密钥在下一次代理请求中真实注入
 *   7. /__api/test 向上游探活
 *   8. 改 admin_token 后旧口令失效、新口令生效
 *   9. 未绑 KV → kv_not_bound
 *
 * 用法：node tests/setup_e2e.mjs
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

/* ───────────────────── mock 上游 ───────────────────── */

const ENV_KEY = 'sk-env-key-should-never-leak';
const KV_KEY = 'sk-kv-key-never-printed-abcdef';
const ADMIN = 'ADMIN-0123456789abcdef-XYZ';
const GATE = 'GATE-0123456789abcdef-XYZ';

let lastReq = null;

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

  if (path.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model-1' }] }));
    return;
  }

  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
});

/* ───────────────────── 内存 KV ───────────────────── */

function makeKV(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    _dump() { return Object.fromEntries(m); },
  };
}

/* ───────────────────── 工具 ───────────────────── */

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

/* ───────────────────── 主流程 ───────────────────── */

async function main() {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const upBase = `http://127.0.0.1:${upPort}/v1`;

  const kv = makeKV({ gate_token: GATE });
  const env = {
    UPSTREAM_BASE: upBase,
    UPSTREAM_KEY: ENV_KEY,
    GATE_TOKEN: GATE,
    ADMIN_TOKEN: ADMIN,
    GATE_KV: kv,
  };

  /* 1. 配置台页面 */
  say('1/9 配置台页面 /__setup');
  {
    const r = await call(env, '/__setup');
    expect(r.status === 200, `GET /__setup → 200（${r.status}）`);
    expect((r.headers.get('content-type') || '').includes('text/html'), 'content-type 是 HTML');
    expect(r.text.includes('配置台'), '页面正文含「配置台」');
    expect(r.text.includes('__api/config'), '页面内引用了配置 API');
    expect(!r.text.includes(GATE), '页面不含门禁明文');
    expect(!r.text.includes(ADMIN), '页面不含管理口令明文');
    expect(!r.text.includes(ENV_KEY), '页面不含上游密钥明文');
    expect((r.headers.get('cache-control') || '').includes('no-store'), '响应禁缓存');

    const r2 = await call(env, '/__setup', { method: 'POST' });
    expect(r2.status === 405, `POST /__setup → 405（${r2.status}）`);
  }

  /* 2. 配置 API 鉴权 */
  say('2/9 配置 API 鉴权');
  {
    let r = await call(env, '/__api/config');
    expect(r.status === 403 && r.json?.error === 'admin_denied', `无 x-admin → 403（${r.status}）`);

    r = await call(env, '/__api/config', { headers: { 'x-admin': 'wrong-admin-token-xxxx' } });
    expect(r.status === 403, `错 x-admin → 403（${r.status}）`);

    r = await call(env, '/__api/config', { method: 'PUT', headers: { 'x-admin': ADMIN } });
    expect(r.status === 405 && r.json?.error === 'method_not_allowed', `PUT → 405（${r.status}）`);
  }

  /* 3. 读取配置（脱敏） */
  say('3/9 读取配置（脱敏）');
  {
    const r = await call(env, '/__api/config', { headers: { 'x-admin': ADMIN } });
    expect(r.status === 200 && r.json?.ok === true, `GET 配置 → 200（${r.status}）`);
    const c = r.json?.config || {};
    expect(c.kv_bound === true, 'kv_bound=true');
    expect(c.upstream_base === upBase, `upstream_base 正确（${c.upstream_base}）`);
    expect(c.upstream_key_configured === true, 'upstream_key_configured=true');
    expect(typeof c.upstream_key_fingerprint === 'string' && c.upstream_key_fingerprint.includes('***'), '密钥只给指纹');
    expect(Boolean(c.gate_fingerprint), '门禁给指纹');
    expect(!r.text.includes(ENV_KEY), '响应不含上游密钥明文');
    expect(!r.text.includes(ADMIN), '响应不含管理口令明文');
    expect(!r.text.includes(GATE), '响应不含门禁明文');
  }

  /* 4. 写入校验 */
  say('4/9 写入校验');
  {
    const H = { 'x-admin': ADMIN };

    let r = await call(env, '/__api/config', { method: 'POST', headers: H, body: { upstream_base: 'ftp://x.com' } });
    expect(r.status === 400 && r.json?.error === 'bad_upstream_base', `非 http(s) → 400（${r.status}）`);

    r = await call(env, '/__api/config', { method: 'POST', headers: H, body: { upstream_base: 'http://b.local/v1' } });
    expect(r.status === 400 && r.json?.error === 'self_loop', `自指 → 400 self_loop（${r.status}）`);

    r = await call(env, '/__api/config', { method: 'POST', headers: H, body: { upstream_key: 'sk-sh' } });
    expect(r.status === 400 && r.json?.error === 'bad_upstream_key', `密钥过短 → 400（${r.status}）`);

    r = await call(env, '/__api/config', { method: 'POST', headers: H, body: { gate_token: 'short' } });
    expect(r.status === 400 && r.json?.error === 'gate_token_too_short', `门禁过短 → 400（${r.status}）`);

    r = await call(env, '/__api/config', { method: 'POST', headers: H, body: { admin_token: 'short' } });
    expect(r.status === 400 && r.json?.error === 'admin_token_too_short', `口令过短 → 400（${r.status}）`);

    r = await call(env, '/__api/config', { method: 'POST', headers: H, body: {} });
    expect(r.status === 400 && r.json?.error === 'nothing_to_save', `空提交 → 400（${r.status}）`);

    r = await call(env, '/__api/config', { method: 'POST', headers: H, body: 'not-json' });
    expect(r.status === 400 && r.json?.error === 'bad_json', `非法 JSON → 400（${r.status}）`);

    expect(kv._dump()['cfg.upstream_key'] === undefined, '校验失败时未写入任何 key');
  }

  /* 5. 正常写入 */
  say('5/9 正常写入 KV');
  {
    const r = await call(env, '/__api/config', {
      method: 'POST',
      headers: { 'x-admin': ADMIN },
      body: { upstream_base: upBase + '/', upstream_key: KV_KEY, model_id: 'kv-model-1' },
    });
    expect(r.status === 200 && r.json?.ok === true, `写入 → 200（${r.status}）`);
    expect((r.json?.saved || []).includes('upstream_key'), 'saved 含 upstream_key');
    expect(kv._dump()['cfg.upstream_key'] === KV_KEY, 'KV 内 upstream_key 已改写');
    expect(kv._dump()['cfg.upstream_base'] === upBase, '尾斜杠已归一化');
    expect(!r.text.includes(KV_KEY), '写入响应不含密钥明文');

    const p = await call(env, '/__ping');
    expect(p.json?.upstream_key_configured === true, '/__ping 立即反映已配置');
    expect(p.json?.model_id === 'kv-model-1', '/__ping 带出了 model_id');
    expect(p.json?.setup_page === '/__setup', '/__ping 指示配置台地址');
    expect(!p.text.includes(KV_KEY), '/__ping 不含密钥明文');
  }

  /* 6. 新密钥真实注入 */
  say('6/9 新密钥真实注入上游');
  {
    lastReq = null;
    const r = await call(env, '/v1/models', { headers: { authorization: `Bearer ${GATE}` } });
    expect(r.status === 200, `代理通过（${r.status}）`);
    expect(lastReq?.headers?.authorization === 'Bearer ' + KV_KEY, '上游收到的是 KV 里的新密钥');
    expect(lastReq?.url === '/v1/models', `路径拼接正确（${lastReq?.url}）`);
  }

  /* 7. 探活 */
  say('7/9 上游探活 /__api/test');
  {
    const r = await call(env, '/__api/test', { method: 'POST', headers: { 'x-admin': ADMIN }, body: {} });
    expect(r.status === 200 && r.json?.ok === true, `探活 → 200 ok（${r.status}/${r.json?.http}）`);
    expect(typeof r.json?.ms === 'number', '返回耗时 ms');
    expect((r.json?.sample || '').includes('mock-model-1'), '样本含 mock 上游返回');
    expect(!r.text.includes(KV_KEY), '探活响应不含密钥明文');

    const bad = await call(env, '/__api/test', { method: 'GET', headers: { 'x-admin': ADMIN } });
    expect(bad.status === 405, `GET 探活 → 405（${bad.status}）`);

    const denied = await call(env, '/__api/test', { method: 'POST', body: {} });
    expect(denied.status === 403, `无口令探活 → 403（${denied.status}）`);
  }

  /* 8. 改管理口令 */
  say('8/9 改管理口令后新旧切换');
  {
    const NEW_ADMIN = 'ADMIN-new-0123456789abcdef';
    const r = await call(env, '/__api/config', {
      method: 'POST',
      headers: { 'x-admin': ADMIN },
      body: { admin_token: NEW_ADMIN },
    });
    expect(r.status === 200, `改口令 → 200（${r.status}）`);
    expect(kv._dump()['cfg.admin_token'] === NEW_ADMIN, 'KV 内 admin_token 已改写');

    const old = await call(env, '/__api/config', { headers: { 'x-admin': ADMIN } });
    expect(old.status === 403, `旧口令立即失效（${old.status}）`);

    const nw = await call(env, '/__api/config', { headers: { 'x-admin': NEW_ADMIN } });
    expect(nw.status === 200, `新口令立即生效（${nw.status}）`);

    const rot = await call(env, '/__admin/rotate', {
      method: 'POST',
      headers: { 'x-admin': NEW_ADMIN },
      body: { gate_token: 'GATE-rotated-0123456789' },
    });
    expect(rot.status === 200, `新口令也能用轮换端点（${rot.status}）`);
  }

  /* 9. 未绑 KV */
  say('9/9 未绑 KV 的降级');
  {
    const envNoKV = { ...env, GATE_KV: undefined };
    const r = await call(envNoKV, '/__api/config', {
      method: 'POST',
      headers: { 'x-admin': ADMIN },
      body: { upstream_base: upBase },
    });
    expect(r.status === 400 && r.json?.error === 'kv_not_bound', `未绑 KV 写入 → 400 kv_not_bound（${r.status}）`);

    const p = await call(envNoKV, '/__ping');
    expect(p.json?.config_source === 'env', '未绑 KV 时 config_source=env');
    expect(p.json?.upstream_key_configured === true, '未绑 KV 仍回落到 env 密钥');
  }

  /* 10. 多密钥管理 /__api/keys */
  say('10 多密钥管理 /__api/keys');
  {
    const ADMIN2 = 'ADMIN-new-0123456789abcdef';
    const GATE2 = 'GATE-rotated-0123456789';
    const H = { 'x-admin': ADMIN2 };
    let r = await call(env, '/__api/keys');
    expect(r.status === 403 && r.json?.error === 'admin_denied', `keys 无 x-admin → 403（${r.status}）`);
    const envNoKV = { ...env, GATE_KV: undefined };
    r = await call(envNoKV, '/__api/keys', { headers: { 'x-admin': ADMIN } });
    expect(r.status === 400 && r.json?.error === 'kv_not_bound', `keys 未绑 KV → 400 kv_not_bound（${r.status}）`);
    r = await call(env, '/__api/keys', { method: 'PATCH', headers: H });
    expect(r.status === 405 && r.json?.error === 'method_not_allowed', `keys PATCH → 405（${r.status}）`);
    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: '{bad json' });
    expect(r.status === 400 && r.json?.error === 'bad_json', `keys 坏 JSON → 400 bad_json（${r.status}）`);

    await kv.put('cfg.upstream_keys', '[]');
    await kv.put('cfg.default_key_id', '');
    r = await call(env, '/__api/keys', { headers: H });
    expect(r.status === 200 && r.json?.ok === true, `keys 空表 → 200（${r.status}）`);
    expect(r.json?.count === 0, `初始 count=0（${r.json?.count}）`);
    expect(!r.json?.default_key_id, '初始无默认槽');

    const G1 = 'SLOT-GATE-aaaa1111-xxxx';
    const G2 = 'SLOT-GATE-bbbb2222-yyyy';
    const K1 = 'sk-slot-aaaa-1111-abcdefg';
    const K2 = 'sk-slot-bbbb-2222-abcdefg';

    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: 'a', key: 'short', gate: G1 } });
    expect(r.status === 400 && r.json?.error === 'bad_upstream_key', `上游密钥过短 → 400 bad_upstream_key（${r.status}）`);
    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: 'a', key: K1, base: 'ftp://x.example', gate: G1 } });
    expect(r.status === 400 && r.json?.error === 'bad_upstream_base', `非 http base → 400 bad_upstream_base（${r.status}）`);
    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: 'a', key: K1, base: BASE, gate: G1 } });
    expect(r.status === 400 && r.json?.error === 'self_loop', `base 指向自身 → 400 self_loop（${r.status}）`);
    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: 'a', key: K1, gate: 'tooshort' } });
    expect(r.status === 400 && r.json?.error === 'gate_token_too_short' && r.json?.min === 16, `门禁串不足 16 位 → 400 带 min:16（${r.status}）`);
    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: 'a', key: K1, gate: GATE2 } });
    expect(r.status === 400 && r.json?.error === 'gate_conflict', `门禁串撞全局 → 400 gate_conflict（${r.status}）`);
    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: 'a', key: K1 } });
    expect(r.status === 400 && r.json?.error === 'gate_token_too_short', `缺专属门禁串 → 400（${r.status}）`);

    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: '甲', key: K1, base: upBase, model: 'mock-model-1', gate: G1 } });
    expect(r.status === 200 && r.json?.ok === true, `建槽 → 200（${r.status}）`);
    const k1 = r.json?.key;
    expect(!!k1?.id, '建槽返回 key.id');
    expect(!r.text.includes(K1), '建槽响应不含上游密钥明文');
    expect(!r.text.includes(G1), '建槽响应不含门禁串明文');
    expect(!!k1?.key_fingerprint && !!k1?.gate_fingerprint, '建槽返回两枚指纹');
    expect(r.json?.count === 1, `建槽后 count=1（${r.json?.count}）`);
    expect(r.json?.default_key_id === k1.id, '首槽自动成为默认');

    r = await call(env, '/__api/keys', { headers: H });
    expect(r.json?.count === 1 && r.json?.keys?.length === 1, 'GET 列表 count=1');
    expect(r.json?.keys?.[0]?.id === k1.id, 'GET 列表含该槽');
    expect(!r.text.includes(K1) && !r.text.includes(G1), 'GET 列表不含任何明文');

    lastReq = null;
    let p = await call(env, '/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + G1 }, body: { model: 'x', messages: [] } });
    expect(p.status === 200, `槽命中代理 → 200（${p.status}）`);
    expect(!!lastReq, '上游收到请求');
    expect(lastReq && lastReq.headers.authorization === 'Bearer ' + K1, '上游收到该槽密钥（authorization）');
    expect(lastReq && lastReq.headers['x-api-key'] === K1, '上游收到该槽密钥（x-api-key）');

    r = await call(env, '/__api/keys', { method: 'PUT', headers: H, body: { id: k1.id, name: '甲-改' } });
    expect(r.status === 200 && r.json?.key?.name === '甲-改', `PUT 改名 → 200（${r.status}）`);
    expect(r.json?.key?.enabled === true, 'PUT 未传 enabled 时保留原值');
    r = await call(env, '/__api/keys', { method: 'PUT', headers: H, body: { id: 'nope', name: 'x' } });
    expect(r.status === 404 && r.json?.error === 'key_not_found', `PUT 不存在 id → 404（${r.status}）`);
    r = await call(env, '/__api/keys', { method: 'PUT', headers: H, body: { name: 'x' } });
    expect(r.status === 400 && r.json?.error === 'bad_key_id', `PUT 缺 id → 400（${r.status}）`);

    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: '乙', key: K2, base: upBase, gate: G2 } });
    expect(r.json?.count === 2, `第二槽 count=2（${r.json?.count}）`);
    expect(r.json?.default_key_id === k1.id, '第二槽不抢默认');
    const k2 = r.json?.key;
    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: '丙', key: 'sk-slot-cccc-3333-abcdefg', gate: G2 } });
    expect(r.status === 400 && r.json?.error === 'gate_conflict', `门禁串与已有槽重复 → 400（${r.status}）`);
    expect(typeof r.json?.hint === 'string' && r.json.hint.includes('乙'), '重复提示带占用者名称');

    r = await call(env, '/__api/keys', { method: 'PUT', headers: H, body: { id: k2.id, default: true } });
    expect(r.status === 200 && r.json?.default_key_id === k2.id, 'PUT default:true 切默认');
    r = await call(env, '/__ping');
    expect(r.json?.default_key_id === k2.id, `/__ping 反映新默认（${r.json?.default_key_id}）`);

    r = await call(env, '/__api/keys', { method: 'PUT', headers: H, body: { id: k2.id, enabled: false } });
    expect(r.status === 200 && r.json?.key?.enabled === false, 'PUT enabled:false 生效');
    p = await call(env, '/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + G2 }, body: { model: 'x' } });
    expect(p.status === 401, `禁用槽的门禁串 → 401（${p.status}）`);

    r = await call(env, '/__api/keys', { method: 'DELETE', headers: H });
    expect(r.status === 400 && r.json?.error === 'bad_key_id', `DELETE 缺 id → 400（${r.status}）`);
    r = await call(env, '/__api/keys?id=nope', { method: 'DELETE', headers: H });
    expect(r.status === 404 && r.json?.error === 'key_not_found', `DELETE 不存在 → 404（${r.status}）`);
    r = await call(env, '/__api/keys?id=' + encodeURIComponent(k2.id), { method: 'DELETE', headers: H });
    expect(r.status === 200 && r.json?.count === 1, `DELETE 成功 → count=1（${r.status}）`);
    r = await call(env, '/__api/keys', { headers: H });
    expect(!r.json?.default_key_id, '删掉默认槽后 default_key_id 清空');
    r = await call(env, '/__api/keys?id=' + encodeURIComponent(k1.id), { method: 'DELETE', headers: H });
    expect(r.status === 200 && r.json?.count === 0, `DELETE 清空 → count=0（${r.status}）`);

    const seed20 = [];
    for (let i = 0; i < 20; i++) seed20.push({ id: 'seed-' + i, key: 'sk-seed-' + i + '-abcdefg', name: 'seed' + i, enabled: true });
    await kv.put('cfg.upstream_keys', JSON.stringify(seed20));
    r = await call(env, '/__api/keys', { method: 'POST', headers: H, body: { name: 'x', key: K1, gate: 'SLOT-GATE-cccc3333-zzzz' } });
    expect(r.status === 400 && r.json?.error === 'too_many_keys' && r.json?.max === 20, `超上限 → 400 too_many_keys max:20（${r.status}）`);
    await kv.put('cfg.upstream_keys', '[]');
    await kv.put('cfg.default_key_id', '');

    await kv.put('cfg.upstream_keys', JSON.stringify([{ id: 'p1', key: K1, gate: 'SLOT-GATE-dddd4444-wwww', enabled: true }]));
    r = await call(env, '/__ping');
    expect(r.json?.keys_count === 1, `/__ping keys_count=1（${r.json?.keys_count}）`);
    await kv.put('cfg.upstream_keys', '[]');
  }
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