import { Worker, parentPort, workerData } from 'node:worker_threads';
import { appendExistingAsync, atomicWriteAsync } from './persistence.mjs';
import { metadata, verifyLog } from './space-journal.mjs';

// A sync checkpoint must be able to wait for an open Windows file handle to
// close. Promise callbacks on the main event loop cannot do that while it is
// inside save()/shutdown(). The writer owns all async handles independently.
const WAITING = 0, WRITING = 1, FINISHED = 2, CANCELLED = 3;
const PHASE = 0, INVALIDATED = 1;
const workerName = 'sepio-space-journal';

if (workerData === workerName) {
  parentPort.on('message', async ({ key, control, plan }) => {
    const current = () => Atomics.load(control, INVALIDATED) === 0;
    let error;
    try {
      if (Atomics.compareExchange(control, PHASE, WAITING, WRITING) === WAITING) {
        if (plan.compact) await atomicWriteAsync(plan.log, plan.bytes, verifyLog, current);
        else if (plan.bytes) await appendExistingAsync(plan.log, plan.bytes, current);
        if (plan.metadata && current()) await atomicWriteAsync(plan.file, plan.metadata, raw => metadata(plan.id, raw), current);
      }
    } catch (err) { error = { message: err.message, code: err.code }; }
    finally {
      Atomics.store(control, PHASE, FINISHED);
      Atomics.notify(control, PHASE);
      parentPort.postMessage({ key, error });
    }
  });
}

let writer, serial = 0;
const requests = new Map();

function getWriter() {
  if (writer) return writer;
  writer = new Worker(new URL(import.meta.url), { workerData: workerName, execArgv: [] });
  writer.on('message', ({ key, error }) => {
    const { resolve, reject } = requests.get(key);
    requests.delete(key);
    if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
    else resolve();
    if (!requests.size) writer.unref();
  });
  writer.once('error', err => {
    for (const { reject } of requests.values()) reject(err);
    requests.clear();
    writer = undefined;
  });
  return writer;
}

export function writeInBackground({ id, file, log, compact, bytes, metadata }) {
  const worker = getWriter(), key = ++serial;
  const control = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  const request = Promise.withResolvers();
  requests.set(key, request);
  worker.ref();
  worker.postMessage({ key, control, plan: { id, file, log, compact, bytes, metadata } });
  return { done: request.promise, cancel() {
    Atomics.store(control, INVALIDATED, 1);
    const phase = Atomics.compareExchange(control, PHASE, WAITING, CANCELLED);
    if (phase === WRITING) Atomics.wait(control, PHASE, WRITING);
    return phase === WRITING || phase === FINISHED;
  } };
}
