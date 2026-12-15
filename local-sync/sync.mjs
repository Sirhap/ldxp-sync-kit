#!/usr/bin/env node
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeSnapshotHash } from '../scripts/lib/snapshotHash.mjs';
import { MARKET16688_MISSING_LIMIT, confirmMissingMarket16688Offers, market16688ShopKey } from '../scripts/lib/market16688.mjs';
import { confirmMissingLdxpOffers, ldxpShopKey } from '../scripts/lib/missingOffers.mjs';
import { LEGACY_MAX_SNAPSHOT_ITEMS, MAX_SNAPSHOT_ITEMS } from '../scripts/lib/syncLimits.mjs';
import { normalizeSyncApiBase, readSyncConfigFile, resolveSyncTarget } from '../scripts/lib/syncTarget.mjs';
import { fetchShopApiSnapshot, fetch16688Snapshot, fetchKa123Snapshot, shouldSkipLocalPush } from '../scripts/push-sync.mjs';

const syncDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(syncDir, '..');
const defaultCheckpoint = path.join(root, 'output', 'local-sync-checkpoint.json');

// 兼容旧目标站，默认每批最多 5 家、800 件。超出商品预算的单店独立推送。
export const BATCH_SIZE = 5;
const BATCH_MAX_ITEMS = 800;
const WRITE_CANCELLED = Symbol('target blocked');

export function parseArgs(args) {
  const result = { apply: false, resume: false, deleteUnavailable: false, only16688: false, concurrency: 1, batchSize: BATCH_SIZE, intervalMs: null, shardIndex: 1, shardCount: 1, limit: 0, shops: [], checkpoint: defaultCheckpoint, checkpointExplicit: false };
  for (const arg of args) {
    if (arg === '--apply') result.apply = true;
    else if (arg === '--delete-unavailable') result.deleteUnavailable = true;
    else if (arg === '--verify-all-16688') result.only16688 = true;
    else if (arg === '--fast') result.fast = true;
    else if (arg === '--resume') result.resume = true;
    else if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--explain') result.explain = true;
    else if (arg.startsWith('--shop=')) result.shops.push(arg.slice(7));
    else if (arg.startsWith('--checkpoint=')) { result.checkpoint = path.resolve(arg.slice(13)); result.checkpointExplicit = true; }
    else if (arg.startsWith('--interval-ms=')) result.intervalMs = Number(arg.slice(14));
    else if (arg.startsWith('--shard=')) {
      const match = arg.slice(8).match(/^(\d+)\/(\d+)$/);
      if (!match) throw new Error('分片格式应为 --shard=序号/总数');
      result.shardIndex = Number(match[1]); result.shardCount = Number(match[2]);
    }
    else if (arg.startsWith('--concurrency=')) result.concurrency = Number(arg.slice(14));
    else if (arg.startsWith('--batch=')) result.batchSize = Number(arg.slice(8));
    else if (arg.startsWith('--limit=')) result.limit = Number(arg.slice(8));
    else throw new Error(`未知参数: ${arg}`);
  }
  if (result.fast && result.intervalMs !== null) throw new Error('--fast 和 --interval-ms 不能同时指定');
  if (!Number.isInteger(result.concurrency) || result.concurrency < 1 || result.concurrency > 8) throw new Error('并发数必须为 1–8');
  if (!Number.isInteger(result.batchSize) || result.batchSize < 1 || result.batchSize > BATCH_SIZE) throw new Error(`批量推送数量必须为 1–${BATCH_SIZE}`);
  if (result.intervalMs !== null && (!Number.isInteger(result.intervalMs) || result.intervalMs < 100)) throw new Error('请求间隔至少为 100 毫秒');
  if (!Number.isInteger(result.shardCount) || result.shardCount < 1 || result.shardCount > 256 || !Number.isInteger(result.shardIndex) || result.shardIndex < 1 || result.shardIndex > result.shardCount) throw new Error('分片范围无效（1 ≤ 序号 ≤ 总数 ≤ 256）');
  if (!result.checkpointExplicit && result.shardCount > 1) result.checkpoint = path.join(root, 'output', `local-sync-checkpoint-${result.shardIndex}-of-${result.shardCount}.json`);
  if (!Number.isInteger(result.limit) || result.limit < 0) throw new Error('limit 必须是非负整数');
  if (result.shops.some((s) => !s.trim())) throw new Error('店铺标识不能为空');
  if (result.deleteUnavailable && !result.apply) throw new Error('--delete-unavailable 需要配合 --apply');
  if (result.resume && !result.apply) throw new Error('--resume 需要配合 --apply');
  return result;
}

/** Environment overrides the dedicated configuration, with legacy settings as a fallback. */
export function loadConfig(env = process.env, files = {}) {
  const config = readSyncConfigFile(files.config || path.join(syncDir, 'config.env'));
  const legacy = readSyncConfigFile(files.legacy);
  return {
    ...resolveSyncTarget(env, config, legacy),
    intervalMinMs: Number(env.SYNC_INTERVAL_MIN_MS ?? (config.SYNC_INTERVAL_MIN_MS || 1000)),
    intervalMaxMs: Number(env.SYNC_INTERVAL_MAX_MS ?? (config.SYNC_INTERVAL_MAX_MS || 2000)),
  };
}

function saveCheckpoint(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}

async function jsonFetch(url, options = {}) {
  const { timeoutMs = 30000, ...init } = options;
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`); error.status = response.status;
    if ((response.headers.get('content-type') || '').includes('application/json')) {
      const data = await response.json().catch(() => null);
      error.shopNotFound = response.status === 404 && data?.error === '店铺不存在';
    }
    throw error;
  }
  return response.json();
}

/** 稳定按店铺 ID 分片，不依赖清单顺序；同一总片数下每家店只落入一个分片。 */
export function shardForShop(shopId, total) {
  return crypto.createHash('sha256').update(String(shopId)).digest().readUInt32BE(0) % total + 1;
}

/** All collectors and detail checks share one schedule, even in fast mode. */
export function createRequestGate(intervalMs = 1000, { maxIntervalMs = 2000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), random = Math.random, now = Date.now } = {}) {
  if (!Number.isInteger(intervalMs) || intervalMs < 100 || !Number.isInteger(maxIntervalMs) || maxIntervalMs < intervalMs) throw new Error("请求间隔范围无效：最小值至少 100 毫秒，最大值不能小于最小值");
  let queue = Promise.resolve();
  let nextAt = 0;
  let blocked = false;
  return {
    block() { blocked = true; },
    cooldown(ms) { nextAt = Math.max(nextAt, now() + ms); },
    isBlocked() { return blocked; },
    before() {
      const job = queue.then(async () => {
        if (blocked) { const error = new Error('已触发源站风控，停止本轮'); error.isRateLimited = true; throw error; }
        while (nextAt > now()) await sleep(nextAt - now());
        if (blocked) { const error = new Error('已触发源站风控，停止本轮'); error.isRateLimited = true; throw error; }
        nextAt = now() + intervalMs + Math.floor(random() * (maxIntervalMs - intervalMs + 1));
      });
      queue = job.catch(() => {});
      return job;
    },
  };
}

/**
 * Serialize target mutations separately from source reads. Even when a backlog
 * builds up, a new send cannot start until the last response and its rate check.
 */
function createTargetWriter(gate, pace) {
  let tail = Promise.resolve();
  return (operation, ...args) => {
    if (!pace) return operation(...args);
    const task = tail.then(async () => {
      if (gate.isBlocked()) throw WRITE_CANCELLED;
      await pace.before();
      if (gate.isBlocked()) throw WRITE_CANCELLED;
      try {
        return await operation(...args);
      } catch (error) {
        if ([401, 403, 429].includes(error?.status)) gate.block();
        throw error;
      }
    });
    // The caller handles the actual error. Keep the queue usable for nonfatal failures.
    tail = task.catch(() => {});
    return task;
  };
}

function sameStorefront(left, right) {
  if (left === right) return true;
  const marketKey = market16688ShopKey(left);
  return Boolean(marketKey && marketKey === market16688ShopKey(right));
}

/** Returns a nonzero failure count for partial runs; injected dependencies permit offline tests. */
export async function runSync(options, deps = {}) {
  const base = normalizeSyncApiBase(options.apiBase);
  const load = deps.load || jsonFetch;
  const minInterval = options.intervalMs ?? options.intervalMinMs ?? 1000;
  const maxInterval = options.intervalMs != null ? options.intervalMs + 1000 : options.intervalMaxMs ?? 2000;
  const gate = deps.gate || createRequestGate(minInterval, { ...deps.sourceClock, maxIntervalMs: maxInterval });
  const write = createTargetWriter(gate, options.fast
    ? createRequestGate(minInterval, { ...deps.writeClock, maxIntervalMs: maxInterval })
    : null);
  const is16688 = (shop) => Boolean(market16688ShopKey(shop.shopUrl));
  const isPartialAdapter = shop => is16688(shop) || shop.adapterType === 'ka123_api';
  const remove = deps.remove || ((shop) => jsonFetch(`${base}/api/admin/shops/${encodeURIComponent(shop.id)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${options.secret}` } }));
  const ingestPost = (entries) => jsonFetch(`${base}/api/ingest`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.secret}` }, body: JSON.stringify({ shops: entries }) });
  const push = deps.push || ((entry) => ingestPost([entry]));
  // 注入了单店 push 的场景（测试替身）不启用批量，避免绕过替身契约。
  const batchLimit = Math.min(Math.max(1, options.batchSize ?? BATCH_SIZE), BATCH_SIZE);
  const pushBatch = deps.pushBatch || (deps.push || batchLimit < 2 ? null : ingestPost);

  /** 从推送结果中取出该店铺的唯一结果；数量不为 1 或状态异常都视为失败。 */
  function pickOutcome(result, shopId) {
    const outcomes = Array.isArray(result?.outcomes) ? result.outcomes : [];
    const matches = outcomes.filter((item) => item?.shopId === shopId);
    if (matches.length !== 1) return null;
    return ['updated', 'unchanged'].includes(matches[0].status) ? matches[0] : null;
  }
  if (options.apply && !options.secret && !deps.push && !deps.pullStructured) throw new Error('缺少 INGEST_SECRET：请配置 local-sync/config.env、环境变量或项目 .dev.vars');
  const readHeaders = options.secret ? { Authorization: `Bearer ${options.secret}` } : undefined;
  const data = await load(`${base}/api/shops?fields=sync&collector=structured-v1`, { headers: readHeaders });
  const pullStructured = deps.pullStructured || ((shop, apply) => jsonFetch(
    apply ? `${base}/api/sync` : `${base}/api/admin/shops/probe`, {
      method: 'POST',
      headers: { ...readHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(apply ? { shopId: shop.id, source: 'structured-v1' } : { shopUrl: shop.shopUrl }),
      timeoutMs: 60000,
    },
  ));
  if (!Array.isArray(data.shops)) throw new Error('同步清单格式不正确');
  const sendClosure = deps.observeClosure || ((shop, state, allowDelete = false) =>
    jsonFetch(`${base}/api/admin/shops/${encodeURIComponent(shop.id)}/closure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.secret}` },
      body: JSON.stringify({ shopUrl: shop.shopUrl, state, allowDelete }),
    }));
  function observeClosure(...args) {
    if (gate.isBlocked()) throw new Error('目标站已停止接收同步');
    return write(sendClosure, ...args);
  }
  const collect = deps.collect || ((shop) => (is16688(shop) ? fetch16688Snapshot : shop.adapterType === 'ka123_api' ? fetchKa123Snapshot : fetchShopApiSnapshot)(shop, {
    requestGate: gate, allowChallengeSolve: false, skipRiskRetry: true, allowEmptyMarket16688: true,
    onShopOpen: options.apply && data.shopClosureGraceSupport && shop.closedSince
      ? () => observeClosure(shop, 'open')
      : undefined,
  }));
  const maxSnapshotItems = Number.isSafeInteger(data.maxSnapshotItems) && data.maxSnapshotItems > 0
    ? Math.min(data.maxSnapshotItems, MAX_SNAPSHOT_ITEMS)
    : LEGACY_MAX_SNAPSHOT_ITEMS;
  if (options.only16688 && (!data.market16688RemovalSupport || !data.partialSnapshotSupport)) {
    throw new Error('目标站不支持 16688 商品下架确认');
  }
  let targets = options.only16688 ? data.shops.filter(is16688) :
    data.shops.filter(s => s.collectionMode === 'structured_feed' || is16688(s) ||
      (s.syncSupported && ['push_ingest', 'shop_api', 'ka123_api'].includes(s.adapterType)));
  if (options.shops.length) {
    const wanted = new Set(options.shops);
    targets = targets.filter(s => wanted.has(s.id) || wanted.has(new URL(s.shopUrl).pathname.split('/').filter(Boolean).at(-1)) ||
      options.shops.some(term => sameStorefront(s.shopUrl, term)));
  }
  const shardCount = options.shardCount ?? 1;
  const shardIndex = options.shardIndex ?? 1;
  targets = targets.filter((shop) => shardForShop(shop.id, shardCount) === shardIndex);
  const scope = {
    shardIndex, shardCount, shops: [...options.shops].sort(), limit: options.limit,
    // Retain the existing checkpoint format for the 16688-only alias.
    ...(options.only16688 ? { verifyAll16688: true } : {}),
  };
  let state = { version: 2, apiBase: base, scope, completed: {}, startShopId: targets.length ? targets[(deps.chooseStart || crypto.randomInt)(targets.length)].id : null };
  if (options.resume) {
    state = JSON.parse(fs.readFileSync(options.checkpoint, 'utf8'));
    if (state.version !== 2 || state.apiBase !== base || JSON.stringify(state.scope) !== JSON.stringify(scope) || !state.completed || Array.isArray(state.completed) || typeof state.completed !== 'object') throw new Error('续跑记录无效或目标地址不匹配');
  }
  // 续跑时已处理的店铺可能已删除，不应因清单缺失而阻断其他店铺。
  for (const term of options.shops) {
    const present = targets.some(shop => shop.id === term || sameStorefront(shop.shopUrl, term) ||
      new URL(shop.shopUrl).pathname.split('/').filter(Boolean).at(-1) === term);
    const completed = options.resume && Object.entries(state.completed).some(([id, value]) => {
      if (id === term || sameStorefront(value, term)) return true;
      try { return new URL(String(value)).pathname.split('/').filter(Boolean).at(-1) === term; } catch { return false; }
    });
    if (!present && !completed) throw new Error(`没有找到支持同步的店铺: ${term}`);
  }
  // 固定按 ID 排序，并按本轮保存的起点轮转；续跑和清单顺序变化仍保持同一入口。
  targets.sort((a, b) => String(a.id).localeCompare(String(b.id), 'en'));
  if (state.startShopId && targets.length) {
    const start = targets.findIndex(shop => String(shop.id).localeCompare(String(state.startShopId), 'en') >= 0);
    if (start > 0) targets = [...targets.slice(start), ...targets.slice(0, start)];
  }
  if (options.limit) targets = targets.slice(0, options.limit);
  if (!options.resume && options.apply) saveCheckpoint(options.checkpoint, state);
  const stats = { total: targets.length, resumed: 0, unchanged: 0, changed: 0, pushed: 0, deleted: 0, closedPending: 0, emptyCandidates: 0, alreadyAbsent: 0, failed: 0, riskSkipped: 0, unprocessed: 0 };
  let cursor = 0;
  console.log(`[local-sync] ${options.apply ? '执行推送' : '预览（不会写入）'}：${targets.length} 家，分片 ${shardIndex}/${shardCount}，并发 ${options.concurrency}，批量 ${pushBatch ? batchLimit : 1} 家/请求，请求间隔 ${minInterval}～${maxInterval}ms，目标 ${base}`);

  // All workers share one bounded batch and at most one in-flight main push.
  const wave = [];
  let waveItems = 0;
  let sending = Promise.resolve();
  let queue = Promise.resolve();
  let writeError;

  /** 推送成功后落断点并输出单店结果。 */
  function finishShop(entry, save = true) {
    if (entry.detailCheckInterrupted) {
      stats.failed++;
      console.warn(`[local-sync] ${entry.shop.id}: ${entry.sourceLabel} 下架复核尚未完成，未记录完成断点`);
      return;
    }
    if (options.apply) {
      state.completed[entry.shop.id] = entry.shop.shopUrl;
      if (save) saveCheckpoint(options.checkpoint, state);
    }
    console.log(`[local-sync] ${entry.shop.id}: ${entry.unchanged ? '未变化' : options.apply ? '已推送' : '有变化'}`);
  }

  /** 推送失败：鉴权或限流错误会熔断后续请求，其余只记该店失败。 */
  function failShop(entry, error) {
    if ([401, 403, 429].includes(error?.status)) gate.block();
    stats.failed++;
    const message = error?.status === 401
      ? "目标站拒绝鉴权，请检查该 API_BASE 对应的 INGEST_SECRET"
      : error instanceof Error ? error.message : String(error);
    console.warn(`[local-sync] ${entry.shop.id}: 失败，未覆盖原数据：${message}`);
  }

  /** 主快照确认成功后，补发该店剩余的下架确认批次（必须单独成批以保证删除原子性）。 */
  async function completePush(entry) {
    const firstBatchSize = entry.verifyLdxp ? 0 : MARKET16688_MISSING_LIMIT;
    for (let offset = firstBatchSize; offset < entry.confirmedMissingOffers.length; offset += MARKET16688_MISSING_LIMIT) {
      if (gate.isBlocked()) { stats.unprocessed++; return; }
      const chunk = entry.confirmedMissingOffers.slice(offset, offset + MARKET16688_MISSING_LIMIT);
      const outcome = pickOutcome(await write(push, {
        shopId: entry.shop.id, shopUrl: entry.shop.shopUrl, ...(entry.partial ? { partial: true } : {}),
        snapshot: { ...entry.snapshot, items: [] },
        confirmedMissingOffers: chunk,
      }), entry.shop.id);
      if (!outcome) throw new Error('推送结果未确认成功');
    }
    stats.pushed++;
    finishShop(entry, false);
  }

  /** Only retry ambiguous transport failures. Auth and throttling stop all new writes. */
  async function flushWave(batch) {
    let result;
    let retrySingles = !pushBatch;
    if (pushBatch) {
      try {
        result = await write(pushBatch, batch.map(entry => entry.payload));
      } catch (error) {
        if (error === WRITE_CANCELLED) { stats.unprocessed += batch.length; return; }
        if ([401, 403, 429].includes(error?.status)) {
          for (const entry of batch) failShop(entry, error);
          return;
        }
        retrySingles = true;
      }
    }
    let acknowledged = false;
    for (const entry of batch) {
      if (retrySingles && gate.isBlocked()) { stats.unprocessed++; continue; }
      try {
        const response = retrySingles ? await write(push, entry.payload) : result;
        if (!pickOutcome(response, entry.shop.id)) throw new Error('推送结果未确认成功');
        await completePush(entry);
        if (Object.hasOwn(state.completed, entry.shop.id)) acknowledged = true;
      } catch (error) {
        if (error === WRITE_CANCELLED) stats.unprocessed++;
        else failShop(entry, error);
      }
    }
    // Only acknowledged entries are in state. Persist the whole batch atomically.
    if (acknowledged) saveCheckpoint(options.checkpoint, state);
  }

  /** Wait for the previous send only when another full batch is ready. */
  async function dispatch() {
    if (!wave.length) return;
    await sending;
    if (gate.isBlocked()) {
      stats.unprocessed += wave.length;
      wave.length = 0;
    } else {
      sending = flushWave(wave.splice(0)).catch(error => {
        writeError = error;
        gate.block();
      });
    }
    waveItems = 0;
  }

  function enqueue(entry) {
    queue = queue.then(async () => {
      if (waveItems + entry.snapshot.items.length > BATCH_MAX_ITEMS) await dispatch();
      if (gate.isBlocked()) { stats.unprocessed++; return; }
      wave.push(entry);
      waveItems += entry.snapshot.items.length;
      if (wave.length >= batchLimit || waveItems >= BATCH_MAX_ITEMS) await dispatch();
    });
    return queue;
  }

  async function worker() {
    while (cursor < targets.length && !gate.isBlocked()) {
      const shop = targets[cursor++];
      if (options.resume && sameStorefront(state.completed[shop.id], shop.shopUrl)) { stats.resumed++; continue; }
      if (shop.collectionMode === 'structured_feed') {
        // Never scrape, remove, hash or push an old snapshot for an advertised source;
        // a timeout or unsupported server must leave its latest verified prices intact.
        try {
          if (!options.apply) {
            await gate.before();
            const result = await pullStructured(shop, false);
            if (result?.dryRun !== true || result?.ok !== true ||
                !['items.v2', 'bigejia.v1'].includes(result.feedFormat) || !(result.validItemCount > 0)) {
              throw new Error('报价源只读校验未通过');
            }
            console.log(`[local-sync] ${shop.id}: ${result.feedFormat} 只读试采 ${result.validItemCount} 件`);
          } else {
            const result = await write(pullStructured, shop, true);
            const outcome = pickOutcome(result, shop.id);
            if (!outcome || outcome.collectorPath !== 'structured-v1' ||
                !['items.v2', 'bigejia.v1'].includes(outcome.feedFormat) || !(outcome.observedCount > 0)) {
              throw new Error('服务器未确认结构化同步成功');
            }
            if (outcome.status === 'unchanged') stats.unchanged++;
            else stats.changed++;
            stats.pushed++;
            state.completed[shop.id] = shop.shopUrl;
            saveCheckpoint(options.checkpoint, state);
            console.log(`[local-sync] ${shop.id}: ${outcome.feedFormat} 服务器核实 ${outcome.observedCount} 件`);
          }
        } catch (error) {
          if (error === WRITE_CANCELLED) { stats.unprocessed++; return; }
          failShop({ shop }, error);
        }
        continue;
      }
      try {
        const snapshot = await collect(shop);
        if (gate.isBlocked()) { stats.unprocessed++; return; }
        const partial = isPartialAdapter(shop) || snapshot.items.length > maxSnapshotItems;
        const verify16688 = is16688(shop) && data.market16688RemovalSupport;
        const verifyLdxp = partial && !isPartialAdapter(shop) && ldxpShopKey(shop.shopUrl) && data.ldxpRemovalSupport;
        let confirmedMissingOffers = [];
        let detailCheckInterrupted = false;
        const sourceLabel = verifyLdxp ? 'LDXP' : '16688';
        if ((verify16688 || verifyLdxp) && data.partialSnapshotSupport) {
          const { shop: stored } = await load(`${base}/api/shops/${encodeURIComponent(shop.id)}/products`, { cache: 'no-store', headers: readHeaders });
          if (stored?.id !== shop.id || !Array.isArray(stored.productItems)) throw new Error('目标站已有报价清单无效');
          const prefix = `${shop.id}:`;
          const previous = stored.productItems
            .filter(item => typeof item?.id === 'string' && item.id.startsWith(prefix) && typeof item.updatedAt === 'string' &&
              (!verifyLdxp || item.lastSyncedAt === null || typeof item.lastSyncedAt === 'string'))
            .map(item => ({
              itemKey: item.id.slice(prefix.length), updatedAt: item.updatedAt,
              ...(verifyLdxp ? { lastSyncedAt: item.lastSyncedAt } : {}),
            }));
          const observed = new Set(snapshot.items.map(item => item.itemKey));
          const confirm = verifyLdxp ? confirmMissingLdxpOffers : confirmMissingMarket16688Offers;
          const { confirmed, interrupted } = await confirm(previous, observed, {
            beforeRequest: () => gate.before(),
          });
          detailCheckInterrupted = interrupted;
          confirmedMissingOffers = confirmed;
          if (interrupted) console.warn(`[local-sync] ${shop.id}: ${sourceLabel} 详情复核中断，未确认的旧报价保留`);
          if (confirmed.length) console.log(`[local-sync] ${shop.id}: ${sourceLabel} 确认 ${confirmed.length} 条商品已下架或不存在`);
        }
        if (snapshot.items.length === 0 && confirmedMissingOffers.length === 0) {
          if (isPartialAdapter(shop)) throw new Error('部分采集店铺空列表不能删除店铺');
          if (!options.apply) { stats.emptyCandidates++; console.log(`[local-sync] ${shop.id}: 无可收录商品，正式同步将删除`); continue; }
          const error = new Error('源站完整采集后无可收录商品'); error.shopUnavailable = 'empty'; throw error;
        }
        if (partial) {
          if (!data.partialSnapshotSupport) throw new Error('目标站尚不支持部分同步，已停止该店推送以保护原有商品');
          if (snapshot.items.length > maxSnapshotItems) {
            console.warn(`[local-sync] ${shop.id}: 商品共 ${snapshot.items.length} 件，仅同步前 ${maxSnapshotItems} 件，其余保留原数据`);
            snapshot.items = snapshot.items.slice(0, maxSnapshotItems);
          } else {
            console.warn(`[local-sync] ${shop.id}: 源站列表完整性未确认，按部分同步保留其余商品`);
          }
        }
        // The target needs a timestamp even for identical content. Avoid sorting
        // and hashing up to 5000 items when the hash cannot suppress a push.
        const unchanged = !partial && !data.syncTimestampSupport && shouldSkipLocalPush({
          shop, snapshot, localHash: computeSnapshotHash(snapshot),
          descriptionPersistence: data.descriptionPersistence, stockObservationSupport: data.stockObservationSupport,
          syncTimestampSupport: data.syncTimestampSupport,
        });
        const entry = { shop, snapshot, partial, verifyLdxp, confirmedMissingOffers, detailCheckInterrupted, sourceLabel, unchanged };
        if (unchanged) {
          stats.unchanged++;
          finishShop(entry);
          continue;
        }
        stats.changed++;
        if (!options.apply) { finishShop(entry); continue; }
        // LDXP sends standalone confirmations so removals can commit atomically.
        const firstBatchSize = verifyLdxp ? 0 : MARKET16688_MISSING_LIMIT;
        const mainConfirmed = confirmedMissingOffers.slice(0, firstBatchSize);
        await enqueue({
          ...entry,
          payload: {
            shopId: shop.id, shopUrl: shop.shopUrl, ...(partial ? { partial: true } : {}),
            snapshot: { ...snapshot, items: snapshot.items },
            ...(mainConfirmed.length ? { confirmedMissingOffers: mainConfirmed } : {}),
          },
        });
      } catch (error) {
        if (error === WRITE_CANCELLED || (gate.isBlocked() && !error?.status)) { stats.unprocessed++; return; }
        const unavailable = error?.shopUnavailable;
        const closed = unavailable === 'closed';
        if (closed && (!options.apply || !data.shopClosureGraceSupport)) {
          stats.closedPending++;
          const note = options.apply ? '目标站尚未启用打烊观察，保留店铺' : '打烊，正式同步后记录观察';
          console.log(`[local-sync] ${shop.id}: ${note}`);
          continue;
        }
        if (options.apply && (closed || ['not_found', 'empty', 'banned'].includes(unavailable))) {
          try {
            const allowDelete = is16688(shop) || options.deleteUnavailable === true;
            const result = closed ? await observeClosure(shop, 'closed', allowDelete) : await write(remove, shop);
            if (closed && result?.shopId === shop.id && result.deleted === false && ['closed', 'retained'].includes(result.state)) {
              stats.closedPending++;
              const deadline = allowDelete && result.deleteNotBefore ? `，最早删除时间 ${result.deleteNotBefore}` : '';
              console.log(`[local-sync] ${shop.id}: 打烊观察中，保留店铺${deadline}`);
              continue;
            }
            if (result?.deleted !== true || result.shopId !== shop.id) throw new Error('删除结果未确认');
            stats.deleted++; state.completed[shop.id] = shop.shopUrl; saveCheckpoint(options.checkpoint, state);
            console.log(`[local-sync] ${shop.id}: 源站店铺不可用，已删除`);
            continue;
          } catch (deleteError) {
            if (deleteError === WRITE_CANCELLED) { stats.unprocessed++; return; }
            if (deleteError?.shopNotFound) {
              stats.alreadyAbsent++; state.completed[shop.id] = shop.shopUrl; saveCheckpoint(options.checkpoint, state);
              console.log(`[local-sync] ${shop.id}: 目标店铺已不存在，无需重复删除`); continue;
            }
            if ([401, 403, 429].includes(deleteError?.status)) gate.block();
            stats.failed++; console.warn(`[local-sync] ${shop.id}: 删除失败：${deleteError instanceof Error ? deleteError.message : String(deleteError)}`); continue;
          }
        }
        if (error?.isRateLimited) {
          stats.riskSkipped++; stats.failed++;
          console.warn(`[local-sync] ${shop.id}: 源站风控，跳过该店：${error.message}`);
          continue;
        }
        if ([401, 403, 429].includes(error?.status)) gate.block();
        stats.failed++;
        const message = error?.status === 401
          ? "目标站拒绝鉴权，请检查该 API_BASE 对应的 INGEST_SECRET"
          : error instanceof Error ? error.message : String(error);
        console.warn(`[local-sync] ${shop.id}: 失败，未覆盖原数据：${message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.concurrency, targets.length) }, worker));
  await dispatch();
  await sending;
  if (writeError) throw writeError;
  if (gate.isBlocked()) {
    stats.unprocessed += targets.length - cursor;
    console.warn(`[local-sync] 目标站鉴权或限流导致停止；未处理 ${stats.unprocessed} 家，请勿自动重试`);
  }
  console.log(`[local-sync] 结果 ${JSON.stringify(stats)}`);
  return stats;
}

/** 只输出代码实际行为；不读取密钥、不执行网络请求。 */
export function describeWorkflow() {
  return {
    mode: '仅说明，不访问网络、不读取密钥、不修改数据',
    credentials: 'INGEST_SECRET 只用于配置的目标 API 地址的 Bearer 鉴权；不向店铺源站发送。目标站整店报价读取需要密钥，读取旧报价做下架复核时预览也需要。',
    destinations: {
      catalog: '从目标 API 的 /api/shops?fields=sync 获取店铺地址及摘要；支持结构化报价模式的店铺由目标服务器采集。',
      source: '从各店铺 URL 指向的源站请求店铺信息和商品列表；pay.ldxp.cn 对应 wzyp.cn。16688 和 LDXP 大店部分同步会逐条复核完整采集结果中缺失的旧报价，每次最多推送 12 条确认。--verify-all-16688 只筛选 16688 店铺。仅源站明确回复商品未上架、已下架或不存在才提交下架确认。',
      push: '使用 --apply 时向目标 API 的 /api/ingest 推送变化快照。',
      delete: '使用 --apply 时，源站明确报告店铺不存在、商家封禁，或完整校验后无可收录商品时，会调用目标 API 的店铺删除接口。首次确认打烊后满 7 天且复查仍打烊才删除；其他平台关闭交易还需 --delete-unavailable。',
    },
    deletion: '删除会同时删除目标站的店铺、商品报价和历史快照；店铺明确不存在或被封禁可按源站单次响应判断；商品总数与列表冲突时会核对分类列表。打烊观察由目标站保存，确认恢复营业后清除。请求风控和普通网络失败不会触发删除。',
    rate: '默认单并发，源站请求间隔 1～2 秒。--fast 沿用配置，采集和提交分别限速，不缩短间隔。单店触发源站风控立即跳过并继续下一家。目标站鉴权失败或限流时停止。多进程不共享限速。',
    defaults: '默认只预览，不写入；仅显式 --apply 才会写入或删除。脚本不会自行设置定时任务。',
    audit: '开源代码和凭据均需使用者自行确认；不要将密钥写入仓库、日志或提示词。',
  };
}

/** The agent runner can receive the same counters emitted by the interactive CLI. */
export async function main(onResult) {
  const options = parseArgs(process.argv.slice(2));
  if (options.explain) { console.log(JSON.stringify(describeWorkflow(), null, 2)); return; }
  if (options.help) {
    console.log('本地采集并推送店铺快照（默认只预览）\n用法：npm run --silent sync:local -- [--explain] [--apply] [--delete-unavailable] [--verify-all-16688] [--resume] [--shop=店铺ID或地址末段] [--limit=数量] [--concurrency=1..8] [--batch=1..5] [--fast | --interval-ms=100以上] [--shard=序号/总数] [--checkpoint=文件]\n配置：local-sync/config.env 或 API_BASE、INGEST_SECRET 环境变量；密钥也可使用项目 .dev.vars');
    return;
  }
  const config = loadConfig();
  const result = await runSync({ ...options, apiBase: config.apiBase, intervalMinMs: config.intervalMinMs, intervalMaxMs: config.intervalMaxMs, secret: config.secret });
  onResult?.(result);
  if (result.failed || result.unprocessed) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(`[local-sync] ${error.message}`); process.exitCode = 1; });
