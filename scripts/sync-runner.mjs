import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { constants } from 'node:os';
import path from 'node:path';
import { main, parseArgs } from '../local-sync/sync.mjs';

/** Run the regular CLI with private logs and emit only the files and final counters. */
async function runLoggedSync(args) {
  const options = parseArgs(args);
  if (options.help || options.explain) return main();

  const output = path.resolve('output');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, 'sync-'));
  const log = path.join(directory, 'sync.log');
  const checkpoint = options.apply ? options.checkpoint : null;
  const startedAt = Date.now();
  const logFd = fs.openSync(log, 'wx', 0o600);
  let stats = null;
  let child;
  const forwardSignal = (signal) => child?.kill(signal);
  try {
    child = fork(new URL('./local-sync.mjs', import.meta.url), args, { stdio: ['ignore', logFd, logFd, 'ipc'] });
    process.once('SIGINT', forwardSignal);
    process.once('SIGTERM', forwardSignal);
    child.once('message', (result) => { stats = result; });
    console.log(JSON.stringify({ event: 'sync-start', pid: child.pid, log, checkpoint }));
    const [code, signal] = await once(child, 'close');
    const exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
    const completion = JSON.stringify({
      event: 'sync-finish', exitCode, signal, elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
      log, checkpoint: checkpoint && fs.existsSync(checkpoint) ? checkpoint : null, stats,
    });
    fs.appendFileSync(log, `${completion}\n`);
    console.log(completion);
    process.exitCode = exitCode;
  } finally {
    process.off('SIGINT', forwardSignal);
    process.off('SIGTERM', forwardSignal);
    fs.closeSync(logFd);
  }
}

runLoggedSync(process.argv.slice(2)).catch((error) => {
  console.error(`[local-sync] ${error.message}`);
  process.exitCode = 1;
});
