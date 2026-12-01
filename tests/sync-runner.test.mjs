import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));

test('统一的 sync:local 命令保留日志、退出码和默认断点续跑', async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sync-runner-test-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const file of ['package.json', 'scripts/sync-runner.mjs', 'scripts/local-sync.mjs', 'scripts/push-sync.mjs',
    'scripts/lib', 'local-sync/sync.mjs', 'public/stock-observation.mjs', 'src/config/brand-rules.json']) {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(path.join(root, file), target, { recursive: true });
  }
  const writes = [];
  let failing = true;
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    const url = new URL(request.url, origin);
    let data;
    if (url.pathname === '/api/shops') {
      data = { shops: ['works', 'retry'].map(id => ({ id, shopUrl: `${origin}/shop/${id}`, adapterType: 'shop_api', syncSupported: true })) };
    } else {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (url.pathname === '/shopApi/Shop/info') {
        data = body.token === 'retry' && failing ? { code: 0, msg: '源站临时失败' } : { code: 1, data: { nickname: body.token, card_count: 1 } };
      } else if (url.pathname === '/shopApi/Shop/goodsList') {
        data = { code: 1, data: { total: 1, list: [{ goods_key: 'offer', name: 'Plus 月卡', price: 15 }] } };
      } else if (url.pathname === '/api/ingest') {
        const [{ shopId }] = body.shops;
        writes.push(shopId);
        data = { failedCount: 0, outcomes: [{ shopId, status: 'updated' }] };
      } else {
        response.statusCode = 404;
        data = {};
      }
    }
    response.end(JSON.stringify(data));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, API_BASE: origin, INGEST_SECRET: 'local-test-key' };
  const run = (...args) => exec('npm', ['run', '--silent', 'sync:local', '--', ...args], { cwd, env });
  const flags = ['--apply', '--interval-ms=100'];

  let first;
  await assert.rejects(run(...flags), (error) => { first = error; return error.code === 1; });
  const events = first.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(event => event.event), ['sync-start', 'sync-finish']);
  const [started, finished] = events;
  assert.equal(first.stderr, '');
  assert.equal(started.log, finished.log);
  assert.equal(started.checkpoint, finished.checkpoint);
  assert.equal(finished.checkpoint, path.join(cwd, 'output', 'local-sync-checkpoint.json'));
  assert.equal(finished.exitCode, 1);
  assert.equal(finished.stats.pushed, 1);
  assert.equal(finished.stats.failed, 1);
  const log = fs.readFileSync(finished.log, 'utf8').trim().split('\n');
  assert.ok(log.some(line => line.includes('retry: 失败，未覆盖原数据：源站临时失败')));
  assert.deepEqual(JSON.parse(log.at(-1)), finished);
  assert.deepEqual(writes, ['works']);
  failing = false;
  const resumed = await run(...flags, '--resume');
  const [, completed] = resumed.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.stats.resumed, 1);
  assert.equal(completed.stats.pushed, 1);
  assert.equal(completed.checkpoint, finished.checkpoint);
  assert.notEqual(completed.log, finished.log);
  assert.deepEqual(writes, ['works', 'retry']);

  const originalFlags = [...flags, '--shop=works'];
  await exec(process.execPath, ['scripts/local-sync.mjs', ...originalFlags], { cwd, env });
  const compatibility = await run(...originalFlags, '--resume');
  const [, oldCheckpoint] = compatibility.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(oldCheckpoint.checkpoint, finished.checkpoint);
  assert.equal(oldCheckpoint.stats.resumed, 1);
  assert.equal(oldCheckpoint.stats.pushed, 0);
  assert.deepEqual(writes, ['works', 'retry', 'works']);
});
