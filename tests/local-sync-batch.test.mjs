import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSync, parseArgs, BATCH_SIZE } from '../local-sync/sync.mjs';

const snapshot = {
  shopName: 'Shop',
  canonicalUrl: 'https://example.test/shop/a',
  description: '',
  items: [{ itemKey: 'one', rawName: 'test', shopCategory: '', price: 1, stockCount: 1, stockStatus: 'normal', itemUrl: 'https://example.test/item/one' }],
};

const makeShops = (ids) => ids.map((id) => ({
  id,
  shopUrl: `https://example.test/shop/${id}`,
  syncSupported: true,
  adapterType: 'push_ingest',
  syncState: 'ready',
}));

const options = (checkpoint, extra = {}) => ({
  apiBase: 'https://example.test', apply: true, resume: false, concurrency: 1, limit: 0, shops: [], checkpoint, ...extra,
});

const tempCheckpoint = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'local-sync-batch-')), 'state.json');

const batchResult = (entries) => ({
  failedCount: 0,
  outcomes: entries.map((entry) => ({ shopId: entry.shopId, status: 'updated' })),
});

test('批量推送把多家店铺合并到同一请求，并全部落断点', async () => {
  const checkpoint = tempCheckpoint();
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const batches = [];
  const stats = await runSync(options(checkpoint), {
    load: async () => ({ shops: makeShops(ids), descriptionPersistence: true }),
    collect: async () => snapshot,
    chooseStart: () => 0,
    push: async () => assert.fail('批量成功时不应回落到逐店推送'),
    pushBatch: async (entries) => { batches.push(entries.map((entry) => entry.shopId)); return batchResult(entries); },
  });

  assert.equal(stats.pushed, ids.length);
  assert.equal(stats.failed, 0);
  assert.equal(batches.length, 2, '6 家店按每批 5 家应拆成 2 次请求');
  assert.deepEqual(batches.map((batch) => batch.length), [5, 1]);
  assert.deepEqual([...batches.flat()].sort(), ids);
  const state = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
  assert.deepEqual(Object.keys(state.completed).sort(), ids);
});

test('整批失败时逐店重试，单店失败不连坐同批其他店铺', async () => {
  const checkpoint = tempCheckpoint();
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const single = [];
  const stats = await runSync(options(checkpoint), {
    load: async () => ({ shops: makeShops(ids), descriptionPersistence: true }),
    collect: async () => snapshot,
    chooseStart: () => 0,
    pushBatch: async () => { throw new Error('HTTP 500'); },
    push: async (entry) => {
      single.push(entry.shopId);
      if (entry.shopId === 'c') throw new Error('network');
      return { failedCount: 0, outcomes: [{ shopId: entry.shopId, status: 'updated' }] };
    },
  });

  assert.equal(stats.failed, 1);
  assert.equal(stats.pushed, ids.length - 1);
  assert.deepEqual([...single].sort(), ids, '降级后每家店都应单独重试一次');
  const state = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(state.completed, 'c'), false, '失败店铺不得记为已完成');
  assert.deepEqual(Object.keys(state.completed).sort(), ['a', 'b', 'd', 'e']);
});

test('--batch=1 关闭批量，退回逐店推送', async () => {
  const checkpoint = tempCheckpoint();
  const single = [];
  const stats = await runSync(options(checkpoint, { batchSize: 1 }), {
    load: async () => ({ shops: makeShops(['a', 'b']), descriptionPersistence: true }),
    collect: async () => snapshot,
    chooseStart: () => 0,
    pushBatch: async () => assert.fail('batchSize=1 时不应发起批量请求'),
    push: async (entry) => { single.push(entry.shopId); return { failedCount: 0, outcomes: [{ shopId: entry.shopId, status: 'updated' }] }; },
  });

  assert.equal(stats.pushed, 2);
  assert.deepEqual(single.sort(), ['a', 'b']);
});

test('批次内单店结果异常时只失败该店铺', async () => {
  const checkpoint = tempCheckpoint();
  const ids = ['a', 'b'];
  const stats = await runSync(options(checkpoint), {
    load: async () => ({ shops: makeShops(ids), descriptionPersistence: true }),
    collect: async () => snapshot,
    chooseStart: () => 0,
    pushBatch: async (entries) => ({
      failedCount: 1,
      outcomes: entries.map((entry) => ({ shopId: entry.shopId, status: entry.shopId === 'b' ? 'failed' : 'updated' })),
    }),
    push: async (entry) => ({ failedCount: 0, outcomes: [{ shopId: entry.shopId, status: 'updated' }] }),
  });

  assert.equal(stats.pushed, 1);
  assert.equal(stats.failed, 1);
  const state = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
  assert.deepEqual(Object.keys(state.completed), ['a']);
});

test('--batch 参数校验在 1–上限之间', () => {
  assert.equal(parseArgs(['--apply', '--batch=5']).batchSize, 5);
  assert.throws(() => parseArgs(['--apply', '--batch=0']), /批量推送数量必须为 1/);
  assert.throws(() => parseArgs([`--apply`, `--batch=${BATCH_SIZE + 1}`]), /批量推送数量必须为 1/);
});

test('并发采集共享批次，上一批未确认时能采集下一批，但不会并行推送或提前落断点', async (t) => {
  const checkpoint = tempCheckpoint();
  t.after(() => fs.rmSync(path.dirname(checkpoint), { recursive: true, force: true }));
  const ids = Array.from({ length: 13 }, (_, i) => String(i));
  const batches = [];
  let active = 0, maxActive = 0, collectedWhileSending = 0;
  const stats = await runSync(options(checkpoint, { concurrency: 3 }), {
    load: async () => ({ shops: makeShops(ids), syncTimestampSupport: true }),
    chooseStart: () => 0,
    collect: async () => {
      await new Promise(resolve => setImmediate(resolve));
      if (active) collectedWhileSending++;
      return snapshot;
    },
    push: async () => assert.fail('不应降级'),
    pushBatch: async entries => {
      batches.push(entries.map(e => e.shopId));
      maxActive = Math.max(maxActive, ++active);
      await new Promise(resolve => setImmediate(resolve));
      const state = JSON.parse(fs.readFileSync(checkpoint));
      for (const entry of entries) assert.ok(!state.completed[entry.shopId]);
      active--;
      return batchResult(entries);
    },
  });
  assert.equal(stats.pushed, ids.length);
  assert.equal(stats.failed, 0);
  assert.ok(collectedWhileSending > 0);
  assert.equal(maxActive, 1);
  assert.deepEqual(batches.map(batch => batch.length), [5, 5, 3]);
  assert.deepEqual(batches.flat().sort(), ids.sort());
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(checkpoint)).completed).sort(), ids);
});

for (const status of [401, 403, 429]) {
  test('批量推送被目标站拒绝时不降级、未发送批次不记断点 HTTP ' + status, async (t) => {
    const checkpoint = tempCheckpoint();
    t.after(() => fs.rmSync(path.dirname(checkpoint), { recursive: true, force: true }));
    let calls = 0, singles = 0;
    const stats = await runSync(options(checkpoint, { concurrency: 3 }), {
      load: async () => ({ shops: makeShops(Array.from({ length: 18 }, (_, i) => String(i))) }),
      chooseStart: () => 0,
      collect: async () => snapshot,
      pushBatch: async entries => {
        calls++;
        if (calls === 1) return batchResult(entries);
        await new Promise(resolve => setImmediate(resolve));
        throw Object.assign(new Error('拒绝'), { status });
      },
      push: async () => { singles++; },
    });
    assert.equal(calls, 2);
    assert.equal(singles, 0);
    assert.equal(stats.failed, 5);
    assert.equal(stats.pushed, 5);
    assert.equal(stats.unprocessed, 8);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(checkpoint)).completed).length, 5);
  });
}

test('超过商品预算时先发送已有批次，超大店独立推送', async (t) => {
  const checkpoint = tempCheckpoint();
  t.after(() => fs.rmSync(path.dirname(checkpoint), { recursive: true, force: true }));
  const batches = [];
  const stats = await runSync(options(checkpoint), {
    load: async () => ({ shops: makeShops(['a','b','c','d']), syncTimestampSupport: true }),
    chooseStart: () => 0,
    collect: async shop => ({ ...snapshot, items: Array({ a: 401, b: 400, c: 801, d: 1 }[shop.id]).fill(snapshot.items[0]) }),
    pushBatch: async entries => { batches.push(entries.map(entry => entry.shopId)); return batchResult(entries); },
    push: async () => assert.fail('不应降级'),
  });
  assert.equal(stats.pushed, 4);
  assert.deepEqual(batches, [['a'], ['b'], ['c'], ['d']]);
});

for (const fast of [false, true]) {
  test(`连续源站风控只跳过受限店铺，后续正常店铺照常提交（fast=${fast}）`, async t => {
    const checkpoint = tempCheckpoint();
    t.after(() => fs.rmSync(path.dirname(checkpoint), { recursive: true, force: true }));
    const delays = [], seen = [], sent = [];
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const stats = await runSync(options(checkpoint, { fast }), {
      load: async () => ({ shops: makeShops(ids) }),
      chooseStart: () => 0,
      gate: { isBlocked: () => false, cooldown: ms => delays.push(ms) },
      collect: async shop => {
        seen.push(shop.id);
        if (shop.id === 'a' || shop.id === 'e') return snapshot;
        throw Object.assign(new Error('HTTP 403'), { isRateLimited: true });
      },
      pushBatch: async entries => { sent.push(...entries.map(e => e.shopId)); return batchResult(entries); },
      push: async () => assert.fail('不应降级'),
    });
    assert.deepEqual(delays, []);
    assert.deepEqual(seen, ids);
    assert.deepEqual(sent, ['a', 'e']);
    assert.equal(stats.failed, 3);
    assert.equal(stats.riskSkipped, 3);
    assert.equal(stats.unprocessed, 0);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(checkpoint)).completed), ['a', 'e']);
  });
}

test('加速模式下批量、降级和删除请求均按同一提交间隔串行调度', async t => {
  const checkpoint = tempCheckpoint();
  t.after(() => fs.rmSync(path.dirname(checkpoint), { recursive: true, force: true }));
  let now = 0, active = 0, peak = 0;
  const starts = [];
  const submit = async () => {
    starts.push(now);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    now += 80;
    active--;
  };
  const stats = await runSync(options(checkpoint, { fast: true, concurrency: 2, batchSize: 2 }), {
    writeClock: { now: () => now, sleep: async ms => { now += ms; }, random: () => starts.length % 2 ? 0.999999 : 0 },
    load: async () => ({ shops: makeShops(['a','b','c','d','e']) }),
    chooseStart: () => 0,
    collect: async shop => {
      if (shop.id === 'c') throw Object.assign(new Error('下架'), { shopUnavailable: 'not_found' });
      return snapshot;
    },
    pushBatch: async entries => {
      await submit();
      if (entries.some(e => e.shopId === 'a')) throw new Error('network');
      return batchResult(entries);
    },
    remove: async shop => { await submit(); return { deleted: true, shopId: shop.id }; },
    push: async entry => { await submit(); return batchResult([entry]); },
  });
  assert.equal(stats.failed, 0);
  assert.equal(stats.pushed, 4);
  assert.equal(stats.deleted, 1);
  assert.equal(peak, 1);
  assert.deepEqual(starts, [0, 1000, 3000, 4000, 6000]);
});

test('目标拒绝在途批次时，排队等待的写入不会发出，未处理数量准确', async t => {
  const checkpoint = tempCheckpoint();
  t.after(() => fs.rmSync(path.dirname(checkpoint), { recursive: true, force: true }));
  const sent = [];
  const stats = await runSync(options(checkpoint, { fast: true, concurrency: 3, batchSize: 1 }), {
    load: async () => ({ shops: makeShops(['a','b','c','d']) }),
    chooseStart: () => 0,
    collect: async shop => {
      if (shop.id === 'b') {
        await new Promise(resolve => setImmediate(resolve));
        throw Object.assign(new Error('下架'), { shopUnavailable: 'not_found' });
      }
      return snapshot;
    },
    push: async entry => {
      sent.push(entry.shopId);
      await new Promise(resolve => setImmediate(resolve));
      throw Object.assign(new Error('HTTP 429'), { status: 429 });
    },
    remove: async shop => { sent.push(shop.id); return { deleted: true, shopId: shop.id }; },
  });
  assert.deepEqual(sent, ['a']);
  assert.equal(stats.failed, 1);
  assert.equal(stats.unprocessed, 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(checkpoint)).completed, {});
});

test('结构化旗舰店由服务器同步：成功按店保存断点，失败不回落到旧抓取或删除', async () => {
  const checkpoint = tempCheckpoint();
  const stores = makeShops(['a', 'b', 'c']);
  for (const row of stores.slice(0, 2)) {
    row.collectionMode = 'structured_feed';
    row.syncSupported = false;
    row.adapterType = 'manual';
  }
  const pulled = [];
  const stats = await runSync(options(checkpoint), {
    load: async (url) => {
      assert.equal(new URL(url).searchParams.get('collector'), 'structured-v1');
      return { shops: stores };
    },
    chooseStart: () => 0,
    collect: async row => {
      assert.equal(row.id, 'c', '受控门店不再访问旧的源站');
      return snapshot;
    },
    pullStructured: async (row, apply) => {
      assert.equal(apply, true);
      pulled.push(row.id);
      if (row.id === 'b') return { outcomes: [{ shopId: 'WRONG', status: 'updated', collectorPath: 'structured-v1', feedFormat: 'items.v2', observedCount: 1 }] };
      return { outcomes: [{ shopId: 'a', status: 'updated', collectorPath: 'structured-v1', feedFormat: 'items.v2', observedCount: 1 }] };
    },
    push: async entry => {
      assert.equal(entry.shopId, 'c');
      return batchResult([entry]);
    },
    remove: async () => assert.fail('结构化同步失败不得删除店铺'),
  });
  assert.deepEqual(pulled, ['a', 'b']);
  assert.equal(stats.failed, 1);
  assert.equal(stats.pushed, 2);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(checkpoint, 'utf8')).completed), ['a', 'c']);
});

test('不带 apply 的结构化门店照常走只读试采，不写断点', async () => {
  const checkpoint = tempCheckpoint();
  const stats = await runSync(options(checkpoint, { apply: false }), {
    load: async () => ({ shops: [{ ...makeShops(['a'])[0], collectionMode: 'structured_feed' }] }),
    collect: async () => assert.fail('不调用旧源'),
    push: async () => assert.fail('不写库'),
    pullStructured: async (_row, apply) => {
      assert.equal(apply, false);
      return { ok: true, dryRun: true, feedFormat: 'items.v2', validItemCount: 12 };
    },
  });
  assert.equal(stats.failed, 0);
  assert.equal(stats.pushed, 0);
  assert(!fs.existsSync(checkpoint));
});
