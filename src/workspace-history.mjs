import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { directChild } from './paths.mjs';
import { SPACE_LAYOUT } from './space-layout.mjs';
import { appendRows, atomicWrite, readJsonLines, readRow, readVerified, replaceRows, reportRecovery, restoreSnapshot } from './persistence.mjs';
import { applyPatch, createPatch, reversePatch, validPatch } from './text-merge.mjs';

const MAX_HISTORY = 5000;
const COMPACTION_BATCH = 250;
const CHECKPOINT_INTERVAL = 20;
export const sha256 = text => createHash('sha256').update(text).digest('hex');
const hashOf = text => text == null ? null : sha256(text);
const hashPattern = /^[a-f0-9]{64}$/;
const sensitiveKeys = new Set(['v', 'id', 'ts', 'by', 'path', 'msgId', 'undoOf', 'sensitive', 'created', 'deleted']);

// A full replacement of a large single-line file is a legitimate line patch.
// Keep its byte range, so browsing history only materializes the requested edit.
function indexPatch(entry, position) {
  if (entry.sensitive || position.length < 64 * 1024) return entry;
  const id = entry.id;
  return Object.defineProperty(entry, 'patch', { configurable: true, enumerable: true, get() {
    const row = readRow(position);
    if (row.id !== id || !validPatch(row.patch)) throw new Error('History record changed on disk: ' + id);
    return row.patch;
  } });
}

function checkedPatch(entry, text, forward) {
  const result = forward ? applyPatch(text, entry.patch) : reversePatch(text, entry.patch);
  const expected = forward ? entry.afterHash : entry.beforeHash;
  if (!result.ok || (expected === null ? result.text !== '' : sha256(result.text) !== expected)) {
    throw new Error('History patch does not match its content hash: ' + entry.path + ' (' + entry.id + ')');
  }
  return expected === null ? null : result.text;
}

export class WorkspaceHistory {
  constructor(file, isSensitive) {
    this.historyFile = file;
    this.historyLogFile = path.basename(file) === SPACE_LAYOUT.history ? path.join(path.dirname(file), SPACE_LAYOUT.historyLog)
      : file.endsWith('.jsonl') ? file : file.replace(/\.json$/, '') + '.jsonl';
    this.blobsDir = path.join(path.dirname(file), SPACE_LAYOUT.historyBlobs);
    this.isSensitive = isSensitive;
    this.history = [];
    this.pendingRecords = [];
    this.byPath = new Map();
    this.logLength = 0;
    this.recoveryIssues = [];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const target of new Set([file, this.historyLogFile])) {
      directChild(path.dirname(target), path.basename(target));
      directChild(path.dirname(target), path.basename(target) + '.bak');
    }
    this.compactAfter = MAX_HISTORY + (fs.existsSync(this.historyLogFile + '.bak') ? COMPACTION_BATCH : 0);
    const report = issue => reportRecovery(this.recoveryIssues, issue);
    const manifest = { schemaVersion: 2, format: 'jsonl', log: path.basename(this.historyLogFile) };
    let header, damagedHeader;
    if (file !== this.historyLogFile && (fs.existsSync(file) || fs.existsSync(file + '.bak'))) {
      try {
        header = readVerified(file, raw => {
          const data = JSON.parse(raw);
          if (Array.isArray(data) || (data?.schemaVersion === 2 && data.format === 'jsonl' && data.log === manifest.log)) return data;
          throw Object.assign(new Error('Invalid history manifest'), { unsupportedSchema: data?.schemaVersion > 2 });
        }, report).value;
      } catch (err) {
        if (err.unsupportedSchema || !(fs.existsSync(this.historyLogFile) || fs.existsSync(this.historyLogFile + '.bak'))) {
          throw Object.assign(err, { historyFile: file });
        }
        damagedHeader = err;
      }
    }
    if (Array.isArray(header)) {
      // Publish the journal before replacing the legacy array. Repeating this
      // migration after interruption produces the same entries and blob names.
      for (const entry of header) this.add(this.encode(entry));
      this.replaceJournal(this.history);
      if (fs.existsSync(file + '.bak')) atomicWrite(file + '.bak', JSON.stringify(manifest));
    } else {
      for (const e of readJsonLines(this.historyLogFile, e => this.validate(e), report, indexPatch)) this.add(e);
      if (!fs.existsSync(this.historyLogFile)) atomicWrite(this.historyLogFile, '');
    }
    if (damagedHeader) restoreSnapshot(file, JSON.stringify(manifest), 'jsonl', damagedHeader.message, report);
    else if (file !== this.historyLogFile && (!header || Array.isArray(header))) atomicWrite(file, JSON.stringify(manifest));
    this.compact();
  }

  validate(e) {
    const invalid = () => { throw new Error('Invalid history record'); };
    if (e?.v !== 2 || typeof e.id !== 'string' || !e.id || typeof e.path !== 'string' || !e.path
        || !Number.isFinite(e.ts) || typeof e.by !== 'string' || typeof e.created !== 'boolean' || typeof e.deleted !== 'boolean') invalid();
    if (e.sensitive || this.isSensitive(e.path)) {
      if (e.sensitive !== true || !Object.keys(e).every(k => sensitiveKeys.has(k))) invalid();
    } else {
      if (![e.beforeHash, e.afterHash].every(h => h === null || typeof h === 'string' && hashPattern.test(h))
          || e.created !== (e.beforeHash === null) || e.deleted !== (e.afterHash === null)
          || ('beforeBlob' in e && e.beforeBlob !== e.beforeHash) || ('afterBlob' in e && e.afterBlob !== e.afterHash)
          || 'before' in e || 'after' in e || !validPatch(e.patch)
          || e.added !== e.patch.reduce((n, h) => n + h.newCount, 0)
          || e.removed !== e.patch.reduce((n, h) => n + h.oldCount, 0)) invalid();
    }
    return e;
  }

  add(entry) {
    this.logLength++;
    this.history.push(entry);
    if (!this.byPath.has(entry.path)) this.byPath.set(entry.path, []);
    this.byPath.get(entry.path).push(entry);
  }

  putBlob(hash, text) {
    directChild(path.dirname(this.blobsDir), path.basename(this.blobsDir));
    fs.mkdirSync(this.blobsDir, { recursive: true });
    const file = directChild(this.blobsDir, hash + '.txt');
    if (fs.existsSync(file)) this.blob(hash);
    else atomicWrite(file, text);
    return hash;
  }

  blob(hash) {
    if (!hashPattern.test(hash)) throw new Error('Invalid history blob hash');
    directChild(path.dirname(this.blobsDir), path.basename(this.blobsDir));
    const file = directChild(this.blobsDir, hash + '.txt');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (err) { if (err.code === 'ENOENT') return undefined; throw err; }
    if (sha256(text) !== hash) throw new Error('Damaged history blob: ' + hash);
    return text;
  }

  encode(change) {
    const { id, ts, by, path, msgId, undoOf, before, after, attribution, merged } = change;
    const entry = { v: 2, id, ts, by, path, ...(msgId != null && { msgId }), ...(undoOf != null && { undoOf }),
      created: 'before' in change ? before == null : change.created ?? true, deleted: 'after' in change ? after == null : change.deleted ?? true };
    if (change.sensitive || this.isSensitive(path)) return { ...entry, sensitive: true };
    const beforeHash = hashOf(before), afterHash = hashOf(after), patch = createPatch(before, after);
    const prior = this.byPath.get(path) ?? [];
    const checkpoint = prior.length >= CHECKPOINT_INTERVAL - 1 && !prior.slice(1 - CHECKPOINT_INTERVAL).some(e => e.afterBlob);
    if (beforeHash && (prior.at(-1)?.afterHash !== beforeHash || checkpoint || after == null)) entry.beforeBlob = this.putBlob(beforeHash, before);
    if (afterHash && (checkpoint || (before == null && after.length >= 64 * 1024))) entry.afterBlob = this.putBlob(afterHash, after);
    return { ...entry, ...(attribution && { attribution }), ...(merged && { merged: true }), beforeHash, afterHash, patch,
      added: patch.reduce((n, h) => n + h.newCount, 0), removed: patch.reduce((n, h) => n + h.oldCount, 0) };
  }

  // Walk contiguous hash links. A later checkpoint can also recover the
  // intact suffix of a journal whose middle record was lost.
  resolveHash(hash, entries, pos, backwards) {
    const steps = [];
    let text;
    while (hash !== null) {
      text = this.blob(hash);
      if (text !== undefined) break;
      const e = entries[pos];
      if (!e || e.sensitive || (backwards ? e.afterHash : e.beforeHash) !== hash) return undefined;
      steps.push(e);
      hash = backwards ? e.beforeHash : e.afterHash;
      pos += backwards ? -1 : 1;
    }
    if (hash === null) text = null;
    for (const e of steps.reverse()) text = checkedPatch(e, text, backwards);
    return text;
  }

  readChangeContent(e) {
    if (e.sensitive || this.isSensitive(e.path)) return { before: null, after: null };
    if ('before' in e && 'after' in e) return { before: e.before, after: e.after };
    const entries = this.byPath.get(e.path) ?? [];
    let i = entries.indexOf(e);
    if (i < 0) {
      i = entries.findIndex(record => record.id === e.id);
      if (i < 0) throw new Error('Missing history entry: ' + e.id);
      e = entries[i];
    }
    let before = this.resolveHash(e.beforeHash, entries, i - 1, true);
    if (before !== undefined) return { before, after: checkedPatch(e, before, true) };
    const after = this.resolveHash(e.afterHash, entries, i + 1, false);
    if (after === undefined) throw new Error('Missing history checkpoint for ' + e.path + ' (' + e.id + ')');
    before = checkedPatch(e, after, false);
    return { before, after };
  }

  replaceJournal(entries, validatePrevious) {
    const positions = replaceRows(this.historyLogFile, entries, validatePrevious);
    for (const [i, entry] of entries.entries()) indexPatch(entry, { file: this.historyLogFile, ...positions[i] });
  }

  compact() {
    if (this.history.length <= MAX_HISTORY) return;
    const retained = this.history.slice(-MAX_HISTORY), seen = new Set();
    // The bounded prefix remains in the on-disk journal and the replay index
    // until rotation. User-visible undo history has the same limit throughout.
    if (this.logLength <= this.compactAfter) { this.history = retained; return; }
    for (const [index, e] of retained.entries()) {
      if (seen.has(e.path) || e.sensitive) continue;
      seen.add(e.path);
      if (e.beforeHash && this.byPath.get(e.path)[0] !== e) {
        const { before } = this.readChangeContent(e);
        retained[index] = { ...e, beforeBlob: this.putBlob(e.beforeHash, before) };
      }
    }
    this.replaceJournal(retained, e => this.validate(e));
    this.history = [];
    this.logLength = 0;
    this.compactAfter = MAX_HISTORY + COMPACTION_BATCH;
    this.byPath.clear();
    for (const e of retained) this.add(e);
  }

  record(changes, by, extra = {}) {
    const batch = this.queueRecord(changes, by, extra);
    this.flushHistory();
    return batch?.result || [];
  }

  // refresh 已移动了文件基线。把当时的内容和归属保留到写盘成功，再次扫描会漏掉这批改动。
  queueRecord(changes, by, extra, onRecorded) {
    if (!changes.length) return;
    const batch = { changes, by, extra, onRecorded };
    this.pendingRecords.push(batch);
    return batch;
  }

  flushHistory() {
    while (this.pendingRecords.length) {
      const batch = this.pendingRecords[0];
      batch.result = this.appendChanges(batch);
      this.pendingRecords.shift(); // 日志已经追加，压缩失败也不能重复追加。
      batch.onRecorded?.(batch.result);
    }
    this.compact();
  }

  appendChanges({ changes, by, extra }) {
    const entries = [];
    try {
      for (const c of changes) {
        if (c.before === c.after && !extra.undoOf) continue;
        const e = this.encode({ ...extra, ...c, id: randomUUID().slice(0, 12), ts: Date.now(), by });
        this.add(e);
        entries.push(e);
      }
      directChild(path.dirname(this.historyLogFile), path.basename(this.historyLogFile));
      const positions = appendRows(this.historyLogFile, entries);
      for (const [i, entry] of entries.entries()) indexPatch(entry, { file: this.historyLogFile, ...positions[i] });
    } catch (err) {
      this.logLength -= entries.length;
      for (const e of entries.reverse()) { this.history.pop(); this.byPath.get(e.path).pop(); }
      throw err;
    }
    return entries.map(e => this.summary(e));
  }

  summary(e) {
    const { id, ts, by, path, created, deleted, undoOf, msgId } = e;
    return { id, ts, by, path, created, deleted, undoOf, msgId,
      ...(e.sensitive ? { sensitive: true } : { added: e.added, removed: e.removed }),
      ...(e.merged && { merged: true }), ...(e.attribution && { attribution: e.attribution }) };
  }
}
