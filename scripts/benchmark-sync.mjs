/** Loopback only. Compare with a local checkout via node scripts/benchmark-sync.mjs <baseline directory>. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const baseline = process.argv[2];
if (!baseline) throw new Error('请提供基线版本目录');
const original = await import(pathToFileURL(path.resolve(baseline, 'local-sync/sync.mjs')));
const current = await import('../local-sync/sync.mjs');
const count = Number(process.argv[3] || 150);
if (!Number.isSafeInteger(count) || count < 1) throw new Error('店铺数应为正整数');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-benchmark-'));
const log = console.log;
const random = Math.random;

/** Use the same alternating jitter for both versions, with real timers and HTTP. */
async function measure(label, kit, flags) {
  const checkpoint = path.join(temp, label + '.json');
  const received = [];
  const requests = [];
  let posts = 0;
  let peak = 0;
  const server = createServer(async (req, res) => {
    peak = Math.max(peak, process.memoryUsage().rss);
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : {};
    const reply = data => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
    };
    if (req.url === '/api/shops?fields=sync') {
      return reply({ syncTimestampSupport: true, maxSnapshotItems: 5000, shops: Array.from({ length: count }, (_, i) => ({
        id: 'shop' + i, shopUrl: origin + '/shop/' + i, adapterType: 'shop_api', syncSupported: true,
      })) });
    }
    if (req.url === '/api/ingest') {
      posts++;
      await sleep(104);
      received.push(...body.shops);
      return reply({ outcomes: body.shops.map(shop => ({ shopId: shop.shopId, status: 'updated' })) });
    }
    requests.push(performance.now());
    await sleep(75);
    const kind = Number(body.token) % 12 === 7 ? 'article' : 'card';
    if (req.url.endsWith('/info')) return reply({ code: 1, data: { nickname: body.token, [kind + '_count']: 50 } });
    if (req.url.endsWith('/goodsList')) {
      const total = kind === body.goods_type ? 50 : 0;
      return reply({ code: 1, data: { total, list: Array.from({ length: total }, (_, i) => ({
        name: 'Plus 月卡 ' + i, goods_key: 'k' + i, price: i + 1,
      })) } });
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let jitter = 0;
  try {
    Math.random = () => ++jitter % 2 ? 0.25 : 0.75;
    console.log = () => {};
    const start = performance.now();
    const stats = await kit.runSync({
      ...kit.parseArgs(['--apply', ...flags]), checkpoint, apiBase: origin, secret: 'loopback-test',
    }, { chooseStart: () => 0 });
    const seconds = (performance.now() - start) / 1000;
    assert.equal(stats.pushed, count);
    assert.equal(stats.failed + stats.unprocessed, 0);
    assert.equal(received.length, count);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(checkpoint)).completed).length, count);
    const stages = [];
    for (let i = 0; i < requests.length; i += 100) {
      const group = requests.slice(i, i + 100);
      if (group.length > 1) stages.push(Math.round((group.at(-1) - group[0]) / (group.length - 1)));
    }
    const digest = createHash('sha256').update(JSON.stringify(received).replaceAll(origin, 'SOURCE')).digest('hex');
    log({ label, seconds: +seconds.toFixed(2), shopsPerMinute: +(count * 60 / seconds).toFixed(2),
      sourceRequests: requests.length, posts, failed: stats.failed, sampledRssMiB: Math.round(peak / 1048576), meanGapMsPer100Requests: stages });
    return { seconds, digest };
  } finally {
    Math.random = random;
    console.log = log;
    server.close();
  }
}

try {
  const before = await measure('baseline', original, []);
  for (const [label, flags] of [['regular', []], ['fast', ['--fast']]]) {
    const result = await measure(label, current, flags);
    assert.equal(result.digest, before.digest);
    log(label, 'throughput change', ((before.seconds / result.seconds - 1) * 100).toFixed(1) + '%');
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
