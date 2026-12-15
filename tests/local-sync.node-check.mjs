import { execFile } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runSync, parseArgs, loadConfig, shardForShop, createRequestGate } from '../local-sync/sync.mjs';
import { computeSnapshotHash } from '../scripts/lib/snapshotHash.mjs';

const snapshot = { shopName: 'Shop', canonicalUrl: 'https://example.test/shop/a', description: '', items: [{itemKey:'one',rawName:'test',shopCategory:'',price:1,stockCount:1,stockStatus:'normal',itemUrl:'https://example.test/item/one'}] };
const shops = ['a', 'b', 'c'].map((id) => ({ id, shopUrl: `https://example.test/shop/${id}`, syncSupported: true, adapterType: 'push_ingest', syncState: 'ready' }));
const load = async () => ({ shops, descriptionPersistence: true });
const options = (checkpoint, extra = {}) => ({ apiBase: 'https://example.test', apply: false, resume: false, concurrency: 1, limit: 0, shops: [], checkpoint, ...extra });
const result = (id) => ({ failedCount: 0, outcomes: [{ shopId: id, status: 'updated' }] });

test('预览不写入；无变化跳过；失败不会上报', async () => {
  const checkpoint = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-')), 'state.json');
  const same = { ...shops[0], contentHashFull: computeSnapshotHash(snapshot), description: '' };
  let pushes = 0;
  const stats = await runSync(options(checkpoint), { load: async () => ({ shops: [same, ...shops.slice(1)] }), collect: async (s) => { if (s.id === 'c') throw new Error('源站不可用'); return snapshot; }, push: async () => { pushes++; } });
  assert.equal(stats.unchanged, 1); assert.equal(stats.changed, 1); assert.equal(stats.failed, 1); assert.equal(pushes, 0); assert.equal(fs.existsSync(checkpoint), false);
});

test('目标支持缺货观察时，相同哈希的零库存快照仍会上报', async () => {
  const checkpoint = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-')), 'state.json');
  const zeroStock = { ...snapshot, items: [{ ...snapshot.items[0], stockCount: 0, stockStatus: 'low' }] };
  const same = { ...shops[0], contentHashFull: computeSnapshotHash(zeroStock), description: '' };
  const sent = [];
  const deps = {
    collect: async () => zeroStock,
    push: async (entry) => { sent.push(entry); return result(entry.shopId); },
  };
  const old = await runSync(options(checkpoint, { apply: true }), { ...deps, load: async () => ({ shops: [same] }) });
  assert.equal(old.unchanged, 1);
  const supported = await runSync(options(checkpoint, { apply: true }), { ...deps, load: async () => ({ shops: [same], stockObservationSupport: true }) });
  assert.equal(supported.pushed, 1);
  assert.deepEqual(sent.map((entry) => entry.snapshot.items[0].stockCount), [0]);
});

test('推送只记录已确认完成的店铺，续跑失败店铺且拒绝不同目标', async () => {
  const checkpoint = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-')), 'state.json');
  const sent = [];
  const push = async (entry) => { sent.push(entry.shopId); if (entry.shopId === 'b') throw new Error('network'); return result(entry.shopId); };
  const first = await runSync(options(checkpoint, { apply: true }), { load, collect: async () => snapshot, push });
  assert.equal(first.failed, 1); assert.deepEqual([...sent].sort(), ['a', 'b', 'c']);
  const resumed = [];
  const second = await runSync(options(checkpoint, { apply: true, resume: true }), { load, collect: async (s) => { resumed.push(s.id); return snapshot; }, push: async (e) => result(e.shopId) });
  assert.deepEqual(resumed, ['b']); assert.equal(second.resumed, 2); assert.equal(second.failed, 0);
  await assert.rejects(runSync(options(checkpoint, { apiBase: 'https://other.test', apply: true, resume: true }), { load, push }), /目标地址不匹配/);
});

test('16688 域名切换后旧网址筛选和同步断点仍匹配同一店铺', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-16688-domain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oldUrl = 'https://www.16688.store/shop/S447917';
  const newUrl = 'https://www.16688.com.cn/shop/S447917';
  const checkpoint = path.join(dir, 'state.json');
  const scoped = options(checkpoint, { apply: true, shops: [oldUrl] });
  const shop = { id: 'market-store', adapterType: 'manual', shopUrl: oldUrl };
  const deps = {
    load: async () => ({ shops: [shop], partialSnapshotSupport: true }),
    collect: async () => snapshot,
    push: async (entry) => result(entry.shopId),
  };
  assert.equal((await runSync(scoped, deps)).pushed, 1);
  shop.shopUrl = newUrl;
  const resumed = await runSync({ ...scoped, resume: true }, {
    ...deps, collect: async () => { throw new Error('已完成店铺被重复采集'); },
  });
  assert.equal(resumed.resumed, 1);
  assert.equal(resumed.failed, 0);
});

test('整店报价拒绝鉴权时停止本轮并保留已有数据', async () => {
  const target = {
    id: 'auth-required-market', shopUrl: 'https://www.16688.store/shop/S123', adapterType: 'manual',
  };
  const secret = 'test-auth-required';
  const requested = [];
  const stats = await runSync(options('/tmp/unused', { secret }), {
    load: async (url, init) => {
      requested.push(url);
      assert.equal(init.headers.Authorization, `Bearer ${secret}`);
      if (new URL(url).pathname === '/api/shops' && new URL(url).searchParams.get('fields') === 'sync') {
        return { shops: [target, shops[0]], partialSnapshotSupport: true, market16688RemovalSupport: true };
      }
      throw Object.assign(new Error('HTTP 401'), { status: 401 });
    },
    chooseStart: () => 0,
    collect: async shop => {
      assert.equal(shop.id, target.id);
      return snapshot;
    },
    push: async () => assert.fail('鉴权失败后不得推送'),
    remove: async () => assert.fail('鉴权失败后不得删除'),
  });
  assert.equal(stats.failed, 1);
  assert.equal(stats.unprocessed, 1);
  assert.equal(stats.pushed, 0);
  assert.equal(stats.deleted, 0);
  assert.equal(requested.length, 2);
  assert(requested[1].endsWith(`/api/shops/${target.id}/products`));
});

test('严格限制参数、店铺范围和远程明文地址', async () => {
  assert.throws(() => parseArgs(['--concurrency=0']), /并发数/);
  assert.throws(() => parseArgs(['--resume']), /apply/);
  assert.throws(() => parseArgs(['--unexpected']), /未知参数/);
  await assert.rejects(runSync(options('/tmp/unused', { apiBase: 'http://example.test' }), { load }), /HTTPS/);
  await assert.rejects(runSync(options('/tmp/unused', { shops: ['absent'] }), { load }), /没有找到/);
});

test('本地 HTTP 接口实际收发同步清单与鉴权快照', async () => {
  const http = await import('node:http');
  const received = [];
  const catalogAuth = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') {
      catalogAuth.push(req.headers.authorization);
      const targets = catalogAuth.length === 1 ? [] : [shops[0]];
      return res.end(JSON.stringify({ shops: targets, descriptionPersistence: true }));
    }
    let body = ''; for await (const chunk of req) body += chunk;
    received.push({ auth: req.headers.authorization, body: JSON.parse(body) });
    res.end(JSON.stringify(result('a')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const checkpoint = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-http-')), 'state.json');
    const apiBase = `http://127.0.0.1:${server.address().port}`;
    const cli = fileURLToPath(new URL('../scripts/local-sync.mjs', import.meta.url));
    await promisify(execFile)(process.execPath, [cli], {
      env: { ...process.env, API_BASE: apiBase, INGEST_SECRET: 'preview-secret' },
    });
    assert.deepEqual(received, []);
    const stats = await runSync(options(checkpoint, { apiBase, apply: true, secret: 'test-secret' }), { collect: async () => snapshot });
    assert.deepEqual(catalogAuth, ['Bearer preview-secret', 'Bearer test-secret']);
    assert.equal(stats.pushed, 1); assert.equal(received[0].auth, 'Bearer test-secret'); assert.equal(received[0].body.shops[0].shopId, 'a');
    assert.equal(fs.readFileSync(checkpoint, 'utf8').includes('test-secret'), false);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});


test('配置文件集中设置地址和密钥，环境变量优先且兼容旧密钥', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = { config: path.join(dir, 'config.env'), legacy: path.join(dir, 'legacy') };
  fs.writeFileSync(files.config, 'API_BASE=https://target.test\nINGEST_SECRET="configured"\n');
  fs.writeFileSync(files.legacy, 'INGEST_SECRET=legacy\n');
  assert.deepEqual(loadConfig({}, files), { apiBase: 'https://target.test', secret: 'configured', intervalMinMs: 1000, intervalMaxMs: 2000 });
  assert.deepEqual(loadConfig({ API_BASE: 'https://override.test', INGEST_SECRET: 'override' }, files), { apiBase: 'https://override.test', secret: 'override', intervalMinMs: 1000, intervalMaxMs: 2000 });
  assert.equal(loadConfig({ API_BASE: 'https://override.test' }, files).secret, '');
  assert.equal(loadConfig({ API_BASE: 'https://target.test:8443' }, files).secret, '');
  assert.equal(loadConfig({ API_BASE: 'https://TARGET.test:443/staging/' }, files).secret, 'configured');
  fs.writeFileSync(files.config, 'API_BASE=https://target.test\nINGEST_SECRET=\n');
  assert.equal(loadConfig({}, files).secret, 'legacy');
  assert.equal(loadConfig({ API_BASE: 'https://override.test' }, files).secret, '');
  fs.writeFileSync(files.legacy, 'API_BASE=https://legacy.test\nINGEST_SECRET=legacy\n');
  assert.equal(loadConfig({}, files).secret, '');
  assert.equal(loadConfig({ API_BASE: 'https://legacy.test' }, files).secret, 'legacy');
});

test('旧推送入口在发送密钥之前拒绝远程明文 HTTP', async () => {
  const cli = fileURLToPath(new URL('../scripts/push-sync.mjs', import.meta.url));
  const noFetch = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = () => { throw new Error('unexpected fetch'); };");
  await assert.rejects(promisify(execFile)(process.execPath, ['--import', noFetch, cli], {
    env: { ...process.env, API_BASE: 'http://target.invalid', INGEST_SECRET: 'test-secret' },
    timeout: 5000,
  }), { stderr: /API_BASE 必须是 HTTPS/ });
});


test('稳定分片覆盖每家店且不会重叠，参数防止过快请求', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `shop-${i}`);
  const shards = [1, 2, 3, 4].map(n => ids.filter(id => shardForShop(id, 4) === n));
  assert.equal(new Set(shards.flat()).size, ids.length);
  assert.ok(shards.every(group => group.length > 0));
  assert.deepEqual(ids.map(id => shardForShop(id, 4)), [...ids].map(id => shardForShop(id, 4)));
  assert.throws(() => parseArgs(['--interval-ms=99']), /100/);
  assert.throws(() => parseArgs(['--shard=3/2']), /分片范围/);
  assert.notEqual(parseArgs(['--shard=1/2']).checkpoint, parseArgs(['--shard=2/2']).checkpoint);
});

test('单店风控时跳过并继续同一源站后续店铺', async () => {
  const checkpoint = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-stop-')), 'state.json');
  const collected=[]; const pushed=[];
  const stats=await runSync(options(checkpoint,{apply:true}), {load, chooseStart:()=>0, collect:async s=>{collected.push(s.id);if(s.id==='a'){const e=new Error('验证码');e.isRateLimited=true;throw e;}return snapshot;},push:async e=>{pushed.push(e.shopId);return result(e.shopId);}});
  assert.deepEqual(collected,['a','b','c']);assert.deepEqual(pushed,['b','c']);
  assert.equal(stats.riskSkipped,1);assert.equal(stats.failed,1);assert.equal(stats.unprocessed,0);
  assert.equal(JSON.parse(fs.readFileSync(checkpoint)).completed.a,undefined);
});

test('源站忽略请求 limit 时仍读取全部分页', async () => {
  const { fetchShopApiSnapshot } = await import('../scripts/push-sync.mjs');
  const original = globalThis.fetch;
  const pageCalls = [];
  const items = Array.from({ length: 24 }, (_, i) => ({ goods_key: `item-${i}`, name: `product ${i}`, price: 10, extend: { stock_count: 1 } }));
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/info')) return Response.json({ code: 1, data: { nickname: 'Test', goods_count: 24 } });
    pageCalls.push(body.current);
    return Response.json({ code: 1, data: { total: 24, list: items.slice((body.current - 1) * 20, body.current * 20) } });
  };
  try {
    const snapshot = await fetchShopApiSnapshot({ shopUrl: 'https://example.test/shop/test' });
    assert.equal(snapshot.items.length, 24);
    assert.deepEqual(pageCalls, [1, 2]);
  } finally { globalThis.fetch = original; }
});

test('限制响应记录具体提示并隐藏敏感内容，重试耗尽后停止', async () => {
  const { fetchShopApiSnapshot, safeSourceMessage } = await import('../scripts/push-sync.mjs');
  const original = globalThis.fetch; let calls = 0; let blocked = false; const delays = [];
  globalThis.fetch = async () => { calls++; return Response.json({ code: 0, msg: '访问频繁，请稍后再试 token=secret123' }); };
  try {
    await assert.rejects(fetchShopApiSnapshot({ shopUrl: 'https://example.test/shop/a' }, { requestGate: { before: async () => {}, cooldown: ms => delays.push(ms), block: () => { blocked = true; } }, allowChallengeSolve: false }), (err) => {
      assert.match(err.message, /HTTP 200/); assert.match(err.message, /访问频繁/); assert.doesNotMatch(err.message, /secret123/); return true;
    });
    assert.equal(calls, 3); assert.deepEqual(delays,[60000,120000]); assert.equal(blocked, true);
    assert.doesNotMatch(safeSourceMessage('联系 a@example.com https://x.test/?token=123'), /example.com|token=123/);
  } finally { globalThis.fetch = original; }
});

test('商家封禁可判定整店不可用，与访问风控区分', async () => {
  const { fetchShopApiSnapshot } = await import('../scripts/push-sync.mjs');
  const original = globalThis.fetch; let blocked = false;
  try {
    globalThis.fetch = async () => Response.json({code: 0, msg:'该商家已被封禁，有疑问请联系平台客服'});
    await assert.rejects(fetchShopApiSnapshot({shopUrl:'https://example.test/shop/a'}, {requestGate:{before:async()=>{},block:()=>{blocked=true;}}}), e => !e.isRateLimited && e.shopUnavailable === "banned" && /商家已被封禁/.test(e.message));
    assert.equal(blocked,false);
    globalThis.fetch = async () => Response.json({code:0,msg:'商家已被关闭交易，有疑问请联系平台客服'});
    await assert.rejects(fetchShopApiSnapshot({shopUrl:'https://example.test/shop/a'}, {requestGate:{before:async()=>{},block:()=>{blocked=true;}}}), e => e.shopUnavailable === "closed");
    const checkpoint = path.join(fs.mkdtempSync(path.join(os.tmpdir(),'sync-delete-')),'state.json');
    let deleted = 0;
    const collect = async () => { const e = new Error('店铺链接不存在'); e.shopUnavailable = 'not_found'; throw e; };
    const remove = async (shop) => { deleted++; return {deleted:true,shopId:shop.id}; };
    const preview = await runSync(options(checkpoint), {load:async()=>({shops:[shops[0]]}),collect,remove});
    assert.equal(deleted,0); assert.equal(preview.failed,1);
    const applied = await runSync(options(checkpoint,{apply:true}), {load:async()=>({shops:[shops[0]]}),collect,remove,push:async()=>{throw Error('不应推送');}});
    assert.equal(deleted,1); assert.equal(applied.deleted,1);
  } finally { globalThis.fetch = original; }
});


test('间隔配置和环境覆盖生效，范围校验且随机取值在边界内', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-interval-'));
  const files = {config:path.join(dir,'config'),legacy:path.join(dir,'legacy')};
  fs.writeFileSync(files.config,'SYNC_INTERVAL_MIN_MS=4000\nSYNC_INTERVAL_MAX_MS=6000\n');
  const config = loadConfig({SYNC_INTERVAL_MAX_MS:'7000'},files);
  assert.equal(config.intervalMinMs,4000); assert.equal(config.intervalMaxMs,7000);
  assert.throws(() => createRequestGate(3000,{maxIntervalMs:2000}), /范围无效/);
  let clock=0;
  const gate=createRequestGate(3000,{maxIntervalMs:5000,random:()=>0.999999,now:()=>clock,sleep:async ms=>{clock+=ms;}});
  await gate.before();await gate.before();assert.equal(clock,5000);
});

test('关闭交易提交观察，显式开关也不能跳过服务端的等待期', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-closed-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const checkpoint = path.join(directory, 'state.json');
  const collect = async () => { const error = new Error('商家已被关闭交易'); error.shopUnavailable = 'closed'; throw error; };
  const calls = [];
  const deps = {
    load: async () => ({ shops: [shops[0]], shopClosureGraceSupport: true }),
    collect, push: async () => assert.fail('打烊店铺不推送商品'),
    remove: async () => assert.fail('打烊不走直接删除接口'),
    observeClosure: async (shop, state, allowDelete) => {
      calls.push({ state, allowDelete });
      return { shopId: shop.id, state: 'closed', deleted: false, deleteNotBefore: '2026-12-04T08:00:00.000Z' };
    },
  };
  const preview = await runSync(options(checkpoint), deps);
  assert.equal(preview.closedPending, 1);
  const first = await runSync(options(checkpoint, { apply: true }), deps);
  assert.equal(first.closedPending, 1);
  const next = await runSync(options(checkpoint, { apply: true, resume: true, deleteUnavailable: true }), deps);
  assert.equal(next.closedPending, 1);
  assert.equal(next.deleted, 0);
  assert.deepEqual(calls, [{ state: 'closed', allowDelete: false }, { state: 'closed', allowDelete: true }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(checkpoint, 'utf8')).completed, {});

  const legacy = await runSync(options(checkpoint, { apply: true, deleteUnavailable: true }), {
    ...deps, load: async () => ({ shops: [shops[0]] }),
  });
  assert.equal(legacy.closedPending, 1);
  assert.equal(legacy.deleted, 0);
  assert.equal(calls.length, 2);
});

test('支持 500ms 配置并维持随机范围，低于下限拒绝', async () => {
  assert.equal(parseArgs(['--interval-ms=100']).intervalMs,100);
  assert.throws(()=>parseArgs(['--interval-ms=99']), /100/);
  let clock=0; const gate=createRequestGate(500,{maxIntervalMs:750,now:()=>clock,random:()=>0,sleep:async ms=>{clock+=ms;}});
  await gate.before();gate.cooldown(2000);await gate.before();assert.equal(clock,2000);
  await gate.before();assert.equal(clock,2500);
});

test('不可信商品总数不能覆盖，重复页不被误认为完整', async () => {
  const {fetchShopApiSnapshot}=await import('../scripts/push-sync.mjs'); const orig=globalThis.fetch;
  const item={goods_key:'a',name:'test',price:10,extend:{stock_count:1}};
  try {
    for (const total of [undefined,null,'bad',-1,0.5,0]) {
      globalThis.fetch=async url=>Response.json(url.endsWith('/info')?{code:1,data:{nickname:'test'}}:{code:1,data:{total,list:[item]}});
      await assert.rejects(fetchShopApiSnapshot(shops[0]),/总数缺失或无效/);
    }
    let calls=0;
    globalThis.fetch=async url=>{if(url.endsWith('/info'))return Response.json({code:1,data:{nickname:'test'}});calls++;return Response.json({code:1,data:{total:2,list:[item]}});};
    await assert.rejects(fetchShopApiSnapshot(shops[0]),/快照不完整/);assert.equal(calls,2);
  } finally {globalThis.fetch=orig;}
});

test('已不存在的目标删除为幂等成功，普通 404 仍失败', async () => {
  const orig=globalThis.fetch;
  const collect=async()=>{const e=new Error('店铺不存在');e.shopUnavailable='not_found';throw e;};
  try {
    for (const [message,absent] of [['店铺不存在',true],['路由不存在',false]]) {
      const checkpoint=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'sync-404-')),'state.json');
      globalThis.fetch=async()=>Response.json({error:message},{status:404});
      const stats=await runSync(options(checkpoint,{apply:true,secret:'test'}),{load:async()=>({shops:[shops[0]]}),collect});
      assert.equal(stats.alreadyAbsent,absent?1:0);assert.equal(stats.failed,absent?0:1);
      assert.equal(Boolean(JSON.parse(fs.readFileSync(checkpoint)).completed.a),absent);
    }
  } finally {globalThis.fetch=orig;}
});


test('完整采集无在售商品时预览提示，正式同步删除；采集错误不删除', async () => {
  const checkpoint = path.join(fs.mkdtempSync(path.join(os.tmpdir(),'sync-empty-')), 'state.json');
  const empty = {...snapshot, items: []}; let removed = 0, pushed = 0;
  const deps = { load: async()=>({shops:[shops[0]]}), collect: async()=>empty, remove: async s=>{removed++;return {deleted:true,shopId:s.id};}, push: async()=>{pushed++;return result('a');} };
  const preview = await runSync(options(checkpoint),deps);
  assert.equal(preview.emptyCandidates,1);assert.equal(removed,0);
  const applied = await runSync(options(checkpoint,{apply:true}),deps);
  assert.equal(applied.deleted,1);assert.equal(removed,1);assert.equal(pushed,0);
  const failed = await runSync(options(checkpoint,{apply:true}),{...deps,collect:async()=>{throw Error('fetch failed');}});
  assert.equal(failed.failed,1);assert.equal(removed,1);
});

test('暂时缺货的商品保留且全店缺货不触发删除', async () => {
  const {buildShopApiSnapshot}=await import('../scripts/push-sync.mjs');
  const snap=buildShopApiSnapshot(shops[0],{nickname:'test'},[{goods_key:'sold',name:'Codex 月卡',price:10,extend:{stock_count:0,show_stock_type:0}}],'https://example.test','a');
  assert.equal(snap.items.length,1);assert.equal(snap.items[0].stockCount,0);
  const checkpoint=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'sync-stock-')),'state.json');let removed=0;
  const stats=await runSync(options(checkpoint,{apply:true}),{load:async()=>({shops:[shops[0]]}),collect:async()=>snap,remove:async()=>{removed++;},push:async()=>result('a')});
  assert.equal(stats.pushed,1);assert.equal(removed,0);
});


test('100ms 下限适用于配置范围和命令行', async () => {
  assert.equal(parseArgs(['--interval-ms=100']).intervalMs, 100);
  assert.throws(() => createRequestGate(99, {maxIntervalMs: 200}), /100/);
  let clock=0; const gate=createRequestGate(100,{maxIntervalMs:100,now:()=>clock,random:()=>0,sleep:async ms=>{clock+=ms;}});
  await gate.before(); await gate.before(); assert.equal(clock,100);
});


test('新轮次随机起点，断点续跑保留起点且覆盖另一半', async () => {
  const checkpoint=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'sync-order-')),'state.json');
  const first=[];const dependencies={load,chooseStart:()=>1,collect:async s=>{first.push(s.id);if(s.id==='c')throw Error('temporary');return snapshot;},push:async e=>result(e.shopId)};
  const one=await runSync(options(checkpoint,{apply:true}),dependencies);
  assert.deepEqual(first,['b','c','a']);assert.equal(one.failed,1);
  assert.equal(JSON.parse(fs.readFileSync(checkpoint)).startShopId,'b');
  const next=[];const two=await runSync(options(checkpoint,{apply:true,resume:true}),{...dependencies,chooseStart:()=>0,collect:async s=>{next.push(s.id);return snapshot;}});
  assert.deepEqual(next,['c']);assert.equal(two.resumed,2);
});

test('单店上限与目标站协商，兼容旧站并保留超限快照的部分标记', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-large-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const checkpoint = path.join(directory, 'state.json');
  const items = Array.from({ length: 5001 }, (_, i) => ({ ...snapshot.items[0], itemKey: String(i) }));
  async function sync(length, capabilities) {
    const entries = [];
    const stats = await runSync(options(checkpoint, { apply: true }), {
      load: async () => ({ shops: [shops[0]], ...capabilities }),
      collect: async () => ({ ...snapshot, items: items.slice(0, length) }),
      push: async entry => { entries.push(entry); return result(entry.shopId); },
    });
    return { stats, entry: entries[0] };
  }
  const capabilities = { maxSnapshotItems: 5000, partialSnapshotSupport: true };
  const exact = await sync(5000, capabilities);
  assert.equal(exact.entry.snapshot.items.length, 5000);
  assert.equal(exact.entry.partial, undefined);
  const oversized = await sync(5001, capabilities);
  assert.equal(oversized.entry.snapshot.items.length, 5000);
  assert.equal(oversized.entry.partial, true);
  const legacy = await sync(5000, { partialSnapshotSupport: true });
  assert.equal(legacy.entry.snapshot.items.length, 2000);
  assert.equal(legacy.entry.partial, true);
  const incompatible = await sync(5001, { maxSnapshotItems: 5000 });
  assert.equal(incompatible.stats.failed, 1);
  assert.equal(incompatible.entry, undefined);
});

test('续跑允许已删除且已完成的指定店铺缺席，未完成的缺失仍报错', async () => {
  const checkpoint=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'sync-missing-')),'state.json');
  const opts=options(checkpoint,{apply:true,shops:['a','b']});
  const collect=async s=>{if(s.id==='a'){const e=new Error('店铺不存在');e.shopUnavailable='not_found';throw e;}throw new Error('temporary');};
  await runSync(opts,{load:async()=>({shops:shops.slice(0,2)}),collect,remove:async s=>({deleted:true,shopId:s.id}),push:async e=>result(e.shopId),chooseStart:()=>0});
  let retried=[];
  const resumed=await runSync({...opts,resume:true},{load:async()=>({shops:[shops[1]]}),collect:async s=>{retried.push(s.id);return snapshot;},push:async e=>result(e.shopId)});
  assert.deepEqual(retried,['b']);assert.equal(resumed.failed,0);
  const state=JSON.parse(fs.readFileSync(checkpoint));delete state.completed.a;fs.writeFileSync(checkpoint,JSON.stringify(state));
  await assert.rejects(runSync({...opts,resume:true},{load:async()=>({shops:[shops[1]]}),push:async e=>result(e.shopId)}),/没有找到支持同步的店铺: a/);
});

test('16688 只允许部分推送，空列表与不支持部分同步的目标均不可删除', async () => {
  const checkpoint = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-16688-')), 'state.json');
  const shop = {id:'16688-test',shopUrl:'https://www.16688.com.cn/shop/S447917',adapterType:'manual',syncSupported:false};
  let sent, removals=0;
  const deps={load:async()=>({shops:[shop],partialSnapshotSupport:true}),chooseStart:()=>0,collect:async()=>snapshot,push:async e=>{sent=e;return result(shop.id);},remove:async()=>{removals++;}};
  const synced=await runSync(options(checkpoint,{apply:true}),deps);
  assert.equal(synced.pushed,1);assert.equal(sent.partial,true);
  const empty=await runSync(options(checkpoint,{apply:true}),{...deps,collect:async()=>({...snapshot,items:[]})});
  assert.equal(empty.failed,1);assert.equal(removals,0);
  const incompatible=await runSync(options(checkpoint,{apply:true}),{...deps,load:async()=>({shops:[shop],partialSnapshotSupport:false})});
  assert.equal(incompatible.failed,1);assert.equal(removals,0);
});

test('16688 只推送详情确认不存在的旧报价，限流时停止复核', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-16688-detail-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const checkpoint = path.join(temp, 'state.json');
  const shop = { id: 'aimart', shopUrl: 'https://www.16688.com.cn/shop/S910427', adapterType: 'manual', syncSupported: false };
  const updatedAt = '2026-11-21T02:29:40.000Z';
  const observed = 'G36654706';
  const absent = 'G67965422';
  const stillExists = 'G20780331';
  const limited = 'G82504891';
  const unchecked = 'G30774515';
  const detailCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'https://www.16688.com.cn/shopApi/goods/detail');
    const key = JSON.parse(request.body).goods_no;
    detailCalls.push(key);
    if (key === absent) return Response.json({ code: 0, msg: '商品不存在', data: null });
    if (key === stillExists) return Response.json({ code: 1, data: { goods_no: key, stock_available_quantity: 0 } });
    if (key === limited) return Response.json({ code: 0, msg: '商品不存在', data: null }, { status: 429 });
    assert.fail(`不应复核 ${key}`);
  });
  let requestsBefore = 0;
  let sent;
  const deps = {
    gate: { before: async () => { requestsBefore++; }, isBlocked: () => false },
    load: async (url, request) => {
      if (new URL(url).searchParams.get('fields') === 'sync') return { shops: [shop], partialSnapshotSupport: true, market16688RemovalSupport: true };
      assert.match(url, /\/api\/shops\/aimart\/products$/);
      assert.equal(request.cache, 'no-store');
      return { shop: { id: shop.id, productItems: [observed, absent, stillExists, limited, unchecked]
        .map(itemKey => ({ id: `${shop.id}:${itemKey}`, updatedAt })) } };
    },
    collect: async () => ({ ...snapshot, items: [{ ...snapshot.items[0], itemKey: observed }] }),
    push: async entry => { sent = entry; return result(shop.id); },
  };
  const preview = await runSync(options(checkpoint), deps);
  assert.equal(preview.failed, 1);
  assert.equal(sent, undefined);
  detailCalls.length = 0;
  requestsBefore = 0;

  const applied = await runSync(options(checkpoint, { apply: true }), deps);
  assert.equal(applied.pushed, 1);
  assert.equal(applied.failed, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(checkpoint, 'utf8')).completed, {});
  assert.equal(sent.partial, true);
  assert.deepEqual(sent.confirmedMissingOffers, [{ itemKey: absent, updatedAt }]);
  assert.deepEqual(detailCalls, [absent, stillExists, limited]);
  assert.equal(requestsBefore, detailCalls.length);
});

test('普通同步默认复核第 12 条以后的报价，并分批推送 16688 下架确认', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-16688-full-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const checkpoint = path.join(temp, 'state.json');
  const shop = { id: 'aimart', shopUrl: 'https://www.16688.com.cn/shop/S910427', adapterType: 'manual' };
  const updatedAt = '2026-11-21T02:29:40.000Z';
  const missing = Array.from({ length: 15 }, (_, index) => 'G'+(10000000+index));
  const productItems = ['one', ...missing].map(key => ({ id: `aimart:${key}`, updatedAt }));
  const lookups = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const key = JSON.parse(request.body).goods_no;
    lookups.push(key);
    return Response.json({ code: 0, msg: '商品不存在', data: null });
  });
  const entries = [];
  const deps = {
    gate: { before: async () => {}, isBlocked: () => false },
    load: async (url, request) => {
      if (new URL(url).searchParams.get('fields') === 'sync') return { shops: [shop, shops[0]], partialSnapshotSupport: true, market16688RemovalSupport: true };
      assert.equal(request.headers.Authorization, 'Bearer test-key');
      return { shop: { id: shop.id, productItems } };
    },
    collect: async current => {
      assert.equal(current.id, shop.id);
      return snapshot;
    },
    push: async entry => { entries.push(entry); return result(shop.id); },
  };
  const args = parseArgs(['--apply', '--shop=aimart', `--checkpoint=${checkpoint}`]);
  const applied = await runSync({ ...args, apiBase: 'https://example.test', secret: 'test-key' }, deps);
  assert.equal(applied.total, 1);
  assert.equal(applied.pushed, 1);
  assert.deepEqual(lookups, missing);
  assert.deepEqual(entries.map(entry => entry.confirmedMissingOffers.length), [12, 3]);
  assert.deepEqual(entries.map(entry => entry.snapshot.items.length), [1, 0]);
  assert.ok(entries.every(entry => entry.partial));
  assert.deepEqual(entries.flatMap(entry => entry.confirmedMissingOffers.map(offer => offer.itemKey)), missing);
  const state = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
  assert.equal(state.scope.verifyAll16688, undefined);
  assert.equal(parseArgs(['--verify-all-16688']).only16688, true);
  assert.equal(state.completed.aimart, shop.shopUrl);
});

test('服务端记录同步时间时，相同哈希的正常库存也会继续上报', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-timestamp-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const checkpoint = path.join(directory, 'state.json');
  const same = { ...shops[0], contentHashFull: computeSnapshotHash(snapshot), description: '' };
  const entries = [];
  const stats = await runSync(options(checkpoint, { apply: true }), {
    load: async () => ({ shops: [same], syncTimestampSupport: true }),
    collect: async () => snapshot,
    push: async entry => { entries.push(entry); return result(same.id); },
  });
  assert.equal(stats.pushed, 1);
  assert.equal(stats.unchanged, 0);
  assert.deepEqual(entries, [{ shopId: same.id, shopUrl: same.shopUrl, snapshot }]);
});

test('LDXP 大店只复核完整采集结果里缺失的旧报价，并保留限流后未确认的报价', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-ldxp-missing-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const checkpoint = path.join(temp, 'state.json');
  const shop = { ...shops[0], shopUrl: 'https://pay.ldxp.cn/shop/XIAOMO' };
  const updatedAt = '2026-11-21T02:29:40.000Z';
  const lastSyncedAt = '2026-11-24T03:00:00.000Z';
  const items = Array.from({ length: 2001 }, (_, i) => ({ ...snapshot.items[0], itemKey: `listing-${i}` }));
  const keys = ['listing-0', 'listing-2000', 'delisted', 'available', 'limited', 'unchecked'];
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'https://wzyp.cn/shopApi/Shop/goodsInfo');
    const key = JSON.parse(request.body).goods_key;
    requested.push(key);
    assert.equal(request.headers.Authorization, undefined);
    if (key === 'available') return Response.json({ code: 1, data: { stock_count: 0 } });
    assert.ok(['delisted', 'limited'].includes(key));
    return Response.json({ code: 0, msg: '商品未上架，如有疑问请联系商家', data: null }, { status: key === 'limited' ? 429 : 200 });
  });
  const entries = [];
  const stats = await runSync(options(checkpoint, { apply: true }), {
    gate: { before: async () => {}, isBlocked: () => false },
    load: async url => new URL(url).searchParams.get('fields') === 'sync'
      ? { shops: [shop], partialSnapshotSupport: true, ldxpRemovalSupport: true }
      : { shop: { id: shop.id, productItems: keys.map(key => ({ id: `${shop.id}:${key}`, updatedAt, lastSyncedAt })) } },
    collect: async () => ({ ...snapshot, items }),
    push: async entry => { entries.push(entry); return result(shop.id); },
  });
  assert.deepEqual(requested, ['delisted', 'available', 'limited']);
  assert.equal(entries[0].snapshot.items.length, 2000);
  assert.equal(entries[0].confirmedMissingOffers, undefined);
  assert.equal(entries[1].snapshot.items.length, 0);
  assert.deepEqual(entries[1].confirmedMissingOffers, [{ itemKey: 'delisted', updatedAt, lastSyncedAt }]);
  assert.equal(stats.failed, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(checkpoint, 'utf8')).completed, {});
});

test('删除已确认的空店、封禁和不存在店铺，保留 16688 打烊与异常响应', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-confirmed-unavailable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cases = [
    ['missing', 'https://www.16688.com.cn/shop/S1000'],
    ['closed', 'https://www.16688.com.cn/shop/S1001'],
    ['invalid', 'https://www.16688.com.cn/shop/S1002'],
    ['ban', 'https://catfk.com/shop/BAN'],
    ['empty', 'https://catfk.com/shop/EMPTY'],
    ['partial', 'https://catfk.com/shop/PARTIAL'],
    ['bad-category', 'https://catfk.com/shop/BAD'],
  ].map(([id, shopUrl]) => ({ id, shopUrl, adapterType: 'push_ingest', syncSupported: true }));
  const closedResponses = new Map([
    ['S1000', { code: 0, msg: '店铺不存在', data: null }],
    ['S1001', { code: 0, msg: '暂时不营业了', data: null }],
    ['S1002', { code: 0, msg: '接口繁忙', data: null }],
  ]);
  const categoryChecks = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const data = JSON.parse(request.body);
    if (url.endsWith('/shop/detail')) return Response.json(closedResponses.get(data.shop_no));
    if (url.endsWith('/Shop/info')) {
      return Response.json(data.token === 'BAN'
        ? { code: 0, msg: '该商家已被封禁，有疑问请联系平台客服' }
        : { code: 1, data: { nickname: data.token, card_count: 3 } });
    }
    if (url.endsWith('/Shop/categoryList')) {
      return Response.json({ code: 1, data: [{ id: data.token === 'BAD' ? null : '123' }] });
    }
    assert.ok(url.endsWith('/Shop/goodsList'));
    if (data.category_id) categoryChecks.push(data.token);
    return Response.json({ code: 1, data: {
      total: data.category_id && data.token === 'PARTIAL' ? 3 : 0,
      list: [],
    } });
  });
  const removed = [];
  const stats = await runSync(options(path.join(dir, 'checkpoint.json'), { apply: true }), {
    gate: { before: async () => {}, isBlocked: () => false },
    load: async () => ({ shops: cases, partialSnapshotSupport: true }),
    remove: async shop => { removed.push(shop.id); return { deleted: true, shopId: shop.id }; },
    push: async () => assert.fail('遭遇不可用店铺或无效快照时不推送'),
  });
  assert.deepEqual(removed.sort(), ['ban', 'empty', 'missing']);
  assert.deepEqual(categoryChecks.sort(), ['EMPTY', 'PARTIAL']);
  assert.equal(stats.deleted, 3);
  assert.equal(stats.closedPending, 1);
  assert.equal(stats.failed, 3);
  assert.equal(stats.riskSkipped, 0);
});

test('确认店铺恢复营业后清除观察，即使后续采集商品失败', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-reopened-shop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shop = { ...shops[0], closedSince: '2026-11-26T00:00:00.000Z' };
  const order = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.endsWith('/Shop/info')) return Response.json({ code: 1, data: { nickname: '恢复营业店铺' } });
    order.push('goodsList');
    return Response.json({ code: 0, msg: '源站列表暂不可用' });
  });
  const stats = await runSync(options(path.join(dir, 'checkpoint.json'), { apply: true }), {
    load: async () => ({ shops: [shop], shopClosureGraceSupport: true }),
    observeClosure: async (_shop, state) => { order.push(state); return { shopId: shop.id, state, deleted: false }; },
    push: async () => assert.fail('列表失败时不应提交商品'),
  });
  assert.deepEqual(order, ['open', 'goodsList']);
  assert.equal(stats.failed, 1);
});

test('--fast 全程保留 1～2 秒请求间隔，超过 100 家也不提速', async t => {
  assert.equal(parseArgs(['--fast']).fast, true);
  assert.throws(() => parseArgs(['--fast', '--interval-ms=500']), /不能同时指定/);
  let now = 0;
  const starts = [];
  const targets = Array.from({ length: 110 }, (_, i) => ({ ...shops[0], id: String(i), shopUrl: 'https://example.test/shop/' + i }));
  t.mock.method(globalThis, 'fetch', async url => {
    starts.push(now);
    if (url.endsWith('/info')) return Response.json({ code: 1, data: { card_count: 1 } });
    return Response.json({ code: 1, data: { total: 1, list: [{ goods_key: 'one', name: 'Plus 月卡', price: 20 }] } });
  });
  const stats = await runSync(options('/tmp/unused', { fast: true }), {
    load: async () => ({ shops: targets, syncTimestampSupport: true }), chooseStart: () => 0,
    sourceClock: { now: () => now, sleep: async ms => { now += ms; }, random: () => starts.length % 2 ? 0.999999 : 0 },
  });
  assert.equal(stats.changed, 110);
  assert.equal(starts.length, 220);
  for (let i = 1; i < starts.length; i++) assert.equal(starts[i] - starts[i - 1], i % 2 ? 1000 : 2000);
});

test('仅有资源商品时不额外请求卡密，限流后跳过该店并继续下一家', async (t) => {
  const kinds = [], delays = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const data = JSON.parse(init.body);
    if (data.token === 'a') return new Response('busy', { status: 429, headers: { 'Retry-After': '5' } });
    if (url.endsWith('/info')) return Response.json({ code: 1, data: { resource_count: 1 } });
    kinds.push(data.goods_type);
    return Response.json({ code: 1, data: { total: 1, list: [{ goods_key: 'one', name: 'Plus 月卡', price: 20 }] } });
  });
  const stats = await runSync(options('/tmp/unused', { fast: true }), {
    load, chooseStart: () => 0,
    gate: { isBlocked: () => false, before: async () => {}, cooldown: ms => delays.push(ms) },
  });
  assert.deepEqual(kinds, ['resource', 'resource']);
  assert.deepEqual(delays, []);
  assert.equal(stats.riskSkipped, 1);
  assert.equal(stats.changed, 2);
});
