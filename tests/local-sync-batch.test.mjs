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
