// Space metadata is a snapshot; messages are replayed in insertion order.
import { t as tr } from './i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { directChild, physicalPath } from './paths.mjs';
import { appendLines, atomicWrite, encodeLines, readJsonLines, readVerified, reportRecovery } from './persistence.mjs';
import { assertSpaceId, checkVersion, metadata, validOp, verifyLog, SPACE_SCHEMA_VERSION } from './space-journal.mjs';
import { writeInBackground } from './store-writer.mjs';

export { assertSpaceId, SPACE_SCHEMA_VERSION };
export const KINDS = ['chat', 'task'];
export const storedKind = d => KINDS.includes(d.kind) ? d.kind : (!d.kind && Array.isArray(d.runs) && d.runs.length ? 'task' : null);

function slim(data) {
  const { messages, nextSeq, updatedAt, schemaVersion, messageStorage, ...fields } = data;
  return { ...fields, schemaVersion: SPACE_SCHEMA_VERSION, messageStorage: 'jsonl' };
}

function stamp(file) {
  const st = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return st && [st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');
}

function messageMap(messages) {
  const map = new Map();
  for (const m of messages) {
    if (!m?.id || typeof m.id !== 'string' || map.has(m.id)) throw new Error('Invalid or duplicate message id');
    map.set(m.id, JSON.stringify(m));
  }
  return map;
}

export function spaceDirectory(spacesDir, id) {
  assertSpaceId(id);
  directChild(path.dirname(spacesDir), path.basename(spacesDir));
  return directChild(spacesDir, id);
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.cache = new Map();
    this.jobs = new Map();
    this.recoveryIssues = [];
    this.corruptRecords = [];
    fs.mkdirSync(dir, { recursive: true });
  }

  get lastRecovery() { return this.recoveryIssues; }
  get lastCorrupt() { return this.corruptRecords; }

  file(id) {
    assertSpaceId(id);
    return path.join(this.dir, `${id}.json`);
  }

  loadAll() {
    this.flushSync();
    const ids = new Set(fs.readdirSync(this.dir).filter(n => /\.json(?:\.bak)?$/.test(n)).map(n => n.replace(/\.json(?:\.bak)?$/, '')));
    const out = [];
    for (const id of ids) {
      try { out.push(this.load(id)); }
      catch { /* load has already reported this record. */ }
    }
    return out;
  }

  logFile(id) {
    const dir = spaceDirectory(this.dir, id);
    directChild(dir, 'messages.jsonl.bak');
    return directChild(dir, 'messages.jsonl');
  }

  load(id) {
    this.flushSync(id);
    return this.readRecord(id);
  }

  readRecord(id) {
    const name = id + '.json';
    try {
      const file = directChild(this.dir, path.basename(this.file(id)));
      directChild(this.dir, name + '.bak');
      const report = issue => reportRecovery(this.recoveryIssues, { id, ...issue });
      const { value: data, restored } = readVerified(file, raw => metadata(id, raw), report);
      // Unopened legacy records belong to backupLegacy, including their exact bytes.
      if (!storedKind(data) && data.messageStorage !== 'jsonl') { this.cache.delete(id); return data; }
      let slimSnapshot = data.schemaVersion === SPACE_SCHEMA_VERSION && data.messageStorage === 'jsonl' && data.messages?.length === 0;
      let rows = [];
      const log = this.logFile(id);
      const journal = data.messageStorage === 'jsonl' || restored;
      const hasLog = journal && (fs.existsSync(log) || (!data.messages?.length && fs.existsSync(log + '.bak')));
      if (hasLog) {
        rows = readJsonLines(log, validOp, report);
        const messages = new Map();
        for (const row of rows) {
          if (row.op === 'upsert') {
            if (row.seq != null) row.message.seq ??= row.seq;
            messages.set(row.message.id, row.message);
          }
          if (row.nextSeq > (data.nextSeq ?? 0)) data.nextSeq = row.nextSeq;
          if (row.updatedAt != null && row.updatedAt >= (data.updatedAt ?? 0)) data.updatedAt = row.updatedAt;
        }
        data.messages = [...messages.values()];
        if (restored && !slimSnapshot && storedKind(data)) {
          // A v1 backup predates the journal marker. Persist the marker so the
          // next restart also sees messages appended after that backup.
          data.schemaVersion = SPACE_SCHEMA_VERSION;
          data.messageStorage = 'jsonl';
          atomicWrite(file, JSON.stringify({ ...slim(data), nextSeq: data.nextSeq, updatedAt: data.updatedAt, messages: [] }));
          slimSnapshot = true;
        }
      }
      data.messages ??= [];
      if (!hasLog) for (const message of data.messages) message.id ??= randomUUID();
      this.cache.set(id, { stamp: stamp(file), journal: hasLog, meta: slimSnapshot ? JSON.stringify(slim(data)) : null,
        messages: hasLog ? messageMap(data.messages) : new Map(), ids: hasLog ? data.messages.map(m => m.id) : [],
        nextSeq: data.nextSeq, updatedAt: data.updatedAt, logOps: rows.length });
      return data;
    } catch (err) {
      this.cache.delete(id);
      if (!this.corruptRecords.some(r => r.file === name && r.reason === err.message)) this.corruptRecords.push({ id, file: name, reason: err.message });
      console.warn(tr('跳过无法读取的记录 {0}：{1}', [name, err.message]));
      throw err;
    }
  }

  plan(data) {
    const { id, nextSeq, updatedAt } = data;
    checkVersion(data);
    const file = directChild(this.dir, path.basename(this.file(id)));
    const disk = stamp(file);
    let prev = this.cache.get(id);
    if ((disk && disk !== prev?.stamp) || (!disk && fs.existsSync(file + '.bak'))) {
      this.readRecord(id);
      prev = this.cache.get(id);
    }
    const log = this.logFile(id);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const fields = slim(data), meta = JSON.stringify(fields);
    const messages = messageMap(data.messages ?? []), ids = [...messages.keys()];
    const clocks = { ...(nextSeq != null && { nextSeq }), ...(updatedAt != null && { updatedAt }) };
    validOp({ v: 2, op: 'meta', ...clocks });
    const hasLog = fs.existsSync(log);
    const compact = !prev?.journal || !hasLog || prev.ids.some((key, i) => key !== ids[i])
      || prev.logOps > Math.max(64, ids.length * 2);
    const rows = [];
    for (const m of data.messages ?? []) {
      if (compact || prev.messages.get(m.id) !== messages.get(m.id)) rows.push({ v: 2, op: 'upsert', message: m });
    }
    if (!rows.length && (compact || prev.nextSeq !== nextSeq || prev.updatedAt !== updatedAt)) rows.push({ v: 2, op: 'meta' });
    if (rows.length) Object.assign(rows.at(-1), clocks);
    return { id, file, log, compact, bytes: encodeLines(rows),
      metadata: disk && meta === prev?.meta ? null : JSON.stringify({ ...fields, ...clocks, messages: [] }),
      state: { journal: true, meta, messages, ids, ...clocks, logOps: rows.length + (compact ? 0 : prev.logOps) } };
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.generation++;
    job.active = job.pending = null;
    // A delta may have reached the log before cancellation of its metadata.
    // Seed the next save from disk in that case.
    if (job.io?.cancel()) this.cache.delete(id);
    job.io = null;
  }

  save(data) {
    this.cancel(data.id);
    const p = this.plan(data);
    try {
      if (p.compact) atomicWrite(p.log, p.bytes, verifyLog);
      else appendLines(p.log, p.bytes);
      if (p.metadata) atomicWrite(p.file, p.metadata, raw => metadata(data.id, raw));
      this.cache.set(data.id, { ...p.state, stamp: stamp(p.file) });
    } catch (err) { this.cache.delete(data.id); throw err; }
  }

  saveAsync(data) {
    assertSpaceId(data.id);
    const id = data.id;
    const snapshot = structuredClone(data);
    let job = this.jobs.get(id);
    if (!job) { job = { generation: 0 }; this.jobs.set(id, job); }
    job.pending = snapshot;
    job.promise ??= Promise.resolve().then(async () => {
      try {
        while (job.pending) {
          const generation = job.generation, current = () => generation === job.generation;
          job.active = job.pending;
          job.pending = null;
          try {
            const p = this.plan(job.active);
            if (p.bytes || p.metadata) {
              job.io = writeInBackground(p);
              await job.io.done;
            }
            if (current()) this.cache.set(id, { ...p.state, stamp: stamp(p.file) });
          } catch (err) {
            if (current()) {
              this.cache.delete(id);
              if (!job.pending) throw err;
            }
          } finally { job.active = null; job.io = null; }
        }
      } finally { this.jobs.delete(id); }
    });
    return job.promise;
  }

  async flush(id) {
    if (id !== undefined) await this.jobs.get(id)?.promise;
    else await Promise.all([...this.jobs.values()].map(job => job.promise));
  }

  flushSync(id) {
    for (const key of id === undefined ? this.jobs.keys() : [id]) {
      const job = this.jobs.get(key), latest = job?.pending ?? job?.active;
      if (latest) this.save(latest);
    }
  }

  createLegacyBackup() {
    const root = directChild(physicalPath(path.dirname(this.dir)), 'legacy-backup');
    fs.mkdirSync(root, { recursive: true });
    const stamp = new Date().toISOString().replace(/:/g, '-');
    for (let n = 0; ; n++) {
      const dir = path.join(root, n ? `${stamp}-${n}` : stamp);
      try { fs.mkdirSync(dir); return dir; }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
  }

  backupLegacy(id, backupDir, inUse) {
    this.flushSync(id);
    const dir = spaceDirectory(this.dir, id);
    const root = directChild(physicalPath(path.dirname(this.dir)), 'legacy-backup');
    if (path.relative(directChild(root, path.basename(backupDir)), backupDir) !== '') throw new Error(tr('目录超出了空间的数据范围'));
    const record = directChild(this.dir, path.basename(this.file(id)));
    const moves = [];
    function collect(from, to) {
      if (!inUse(from)) { moves.push([from, to]); return; }
      // 完整的共享目录（包括联接）留在原处，只需拆分通往共享子目录的那些祖先。
      if (inUse(from, { includeChildren: false }) || !fs.lstatSync(from).isDirectory()) return;
      for (const name of fs.readdirSync(from)) collect(path.join(from, name), path.join(to, name));
    }
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) collect(dir, path.join(backupDir, id));
    const backup = directChild(this.dir, path.basename(record) + '.bak');
    if (fs.existsSync(backup)) moves.push([backup, path.join(backupDir, path.basename(backup))]);
    moves.push([record, path.join(backupDir, path.basename(record))]); // 记录最后移，下次启动才能重试。
    for (const [, to] of moves) fs.mkdirSync(path.dirname(to), { recursive: true });

    const rename = (from, to) => {
      if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error(tr('目标已存在：{0}', [to]));
      fs.renameSync(from, to);
    };
    const moved = [];
    try {
      for (const [from, to] of moves) {
        rename(from, to);
        moved.push([from, to]);
      }
    } catch (e) {
      const errors = [e.message];
      for (const [from, to] of moved.reverse()) {
        try { rename(to, from); }
        catch (restoreError) { errors.push(tr('无法将 {0} 移回 {1}：{2}', [to, from, restoreError.message])); }
      }
      throw new Error(errors.join('\n'));
    }
    this.cache.delete(id);
  }

  remove(id, { inUse = () => false } = {}) {
    const name = path.basename(this.file(id));
    this.cancel(id);
    this.cache.delete(id);
    const clean = (dir, base, protectedFile) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir)) {
        if (entry !== base + '.bak' && !entry.startsWith(base + '.corrupt.')
            && !entry.startsWith(base + '.tmp') && !(entry.startsWith(base + '.') && entry.endsWith('.tmp'))) continue;
        const file = path.join(dir, entry);
        if (!protectedFile?.(file)) fs.rmSync(file, { force: true });
      }
      const primary = path.join(dir, base);
      if (!protectedFile?.(primary)) fs.rmSync(primary, { force: true });
    };
    clean(spaceDirectory(this.dir, id), 'messages.jsonl', inUse);
    clean(this.dir, name);
  }
}
