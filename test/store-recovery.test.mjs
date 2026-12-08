import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Store, SPACE_SCHEMA_VERSION } from '../src/store.mjs';
import { Space } from '../src/space.mjs';
import { physicalPath } from '../src/paths.mjs';
import { startServer } from '../src/app-server.mjs';
import { apiRequest, makeSpace, tempDir } from './helpers.mjs';

function fixture() {
  const store = new Store(path.join(tempDir(), 'spaces'));
  const data = { id: 'journal-space', kind: 'chat', title: 'first', messages: [{ id: 'a', text: 'one' }], nextSeq: 2, updatedAt: 10 };
  return { store, data, file: store.file(data.id), log: store.logFile(data.id) };
}
const read = file => fs.readFileSync(file, 'utf8');
const rows = file => read(file).trimEnd().split('\n').map(line => JSON.parse(line));
const list = (dir, prefix) => fs.readdirSync(dir).filter(name => name.startsWith(prefix));

test('message upserts append after reopening; message-only saves never touch the slim snapshot', () => {
  const { store, data, file, log } = fixture();
  store.save(data);
  assert.equal(SPACE_SCHEMA_VERSION, 2);
  const meta = JSON.parse(read(file));
  assert.deepEqual([meta.schemaVersion, meta.messageStorage, meta.messages], [2, 'jsonl', []]);
  const stamp = fs.statSync(file, { bigint: true }).mtimeNs;
  const prefix = read(log);
  const next = new Store(store.dir), loaded = next.load(data.id);
  loaded.messages.push({ id: 'b', text: 'two' });
  loaded.updatedAt++; loaded.nextSeq++;
  next.save(loaded);
  assert.ok(read(log).startsWith(prefix));
  assert.deepEqual(rows(log).map(r => r.message.id), ['a', 'b']);
  loaded.messages[0].text = 'edited';
  next.save(loaded);
  loaded.updatedAt++;
  next.save(loaded);
  assert.deepEqual(rows(log).map(r => r.op), ['upsert', 'upsert', 'upsert', 'meta']);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, stamp);
  assert.ok(!fs.existsSync(file + '.bak'));
  const replayed = store.loadAll()[0];
  assert.deepEqual([replayed.messages, replayed.updatedAt, replayed.nextSeq], [loaded.messages, loaded.updatedAt, loaded.nextSeq]);
  loaded.title = 'changed';
  next.save(loaded);
  assert.deepEqual(JSON.parse(read(file + '.bak')), meta);
});

test('message compaction preserves edits, reordering and deletions and rotates verified logs', () => {
  const { store, data, log } = fixture();
  store.save(data);
  for (let i = 0; i < 75; i++) { data.messages[0].text = String(i); store.save(data); }
  assert.ok(rows(log).length < 20);
  assert.ok(rows(log + '.bak').length >= 64);
  data.messages.unshift({ id: 'b', text: 'first now' });
  store.save(data);
  assert.deepEqual(rows(log).map(r => r.message.id), ['b', 'a']);
  data.messages.reverse();
  store.save(data);
  assert.deepEqual(store.load(data.id).messages, data.messages);
  data.messages = [];
  store.save(data);
  assert.deepEqual(store.load(data.id).messages, []);
  assert.deepEqual(rows(log + '.bak').map(r => r.message.id), ['a', 'b']);
});

test('legacy bytes survive inspection and v1 inline messages migrate on save; newer formats are protected', t => {
  const { store, data, log, file } = fixture();
  const original = JSON.stringify({ ...data, schemaVersion: 1 }, null, 3);
  fs.writeFileSync(file, original);
  const legacy = ' {\n "id": "old-bytes" } \n';
  fs.writeFileSync(store.file('old-bytes'), legacy);
  const loaded = store.loadAll().find(s => s.id === data.id);
  assert.deepEqual(loaded.messages, data.messages);
  assert.equal(read(file), original);
  assert.equal(read(store.file('old-bytes')), legacy);
  store.save(loaded);
  assert.equal(read(file + '.bak'), original);
  assert.deepEqual(rows(log)[0].message, data.messages[0]);
  const newer = JSON.stringify({ ...data, schemaVersion: 3 });
  fs.writeFileSync(file, newer);
  t.mock.method(console, 'warn', () => {});
  assert.throws(() => store.load(data.id), /schemaVersion.*3/);
  assert.throws(() => store.save(data), /schemaVersion.*3/);
  assert.equal(read(file), newer);
  for (const v of [0, -1, 1.5, '2', null]) assert.throws(() => store.save({ ...data, schemaVersion: v }), /schemaVersion/);
});

test('startup quarantines broken metadata, replays newer messages, and reports unrecoverable files through HTTP', async t => {
  const space = makeSpace(tempDir());
  const { store, id } = space, file = store.file(id);
  space.data.title = 'second snapshot';
  space.save();
  space.data.messages.push({ id: 'after-backup', text: 'durable message', kind: 'user' });
  space.save();
  const backup = read(file + '.bak');
  fs.writeFileSync(file, '{broken');
  const bad = store.file('broken-id');
  fs.writeFileSync(bad, '{also broken');
  const warn = t.mock.method(console, 'warn', () => {});
  const server = await startServer({ port: 0, dataDir: path.dirname(store.dir), mock: true });
  t.after(() => server.close());
  const info = await (await apiRequest(server, '/api/app')).json();
  assert.deepEqual([info.recoveredSpaces, info.corruptSpaces, warn.mock.callCount()], [1, 1, 2]);
  assert.equal(info.recoveryIssues[0].id, id);
  assert.equal(info.recoveryIssues[0].source, 'backup');
  assert.equal(read(info.recoveryIssues[0].quarantine), '{broken');
  assert.equal(read(file), backup);
  assert.equal(info.corruptRecords[0].file, 'broken-id.json');
  assert.equal(read(bad), '{also broken');
  const recovered = await (await apiRequest(server, '/api/spaces/' + id)).json();
  assert.equal(recovered.messages.at(-1).id, 'after-backup');
  assert.equal(list(store.dir, id + '.json.corrupt.').length, 1);
});

test('legacy backup moves the rolling snapshot with the primary and does not resurrect it on reopen', () => {
  const { store, data, file } = fixture();
  const original = '  ' + JSON.stringify({ id: data.id });
  fs.writeFileSync(file, original);
  fs.writeFileSync(file + '.bak', original + '\n');
  store.loadAll();
  const dir = store.createLegacyBackup();
  store.backupLegacy(data.id, dir, () => false);
  assert.equal(read(path.join(dir, path.basename(file))), original);
  assert.equal(read(path.join(dir, path.basename(file) + '.bak')), original + '\n');
  assert.deepEqual(new Store(store.dir).loadAll(), []);
});

test('a restored v1 metadata backup keeps replaying its migrated journal across subsequent restarts', t => {
  const { store, data, file } = fixture();
  fs.writeFileSync(file, JSON.stringify({ ...data, schemaVersion: 1 }));
  const migrated = store.load(data.id);
  store.save(migrated);
  migrated.messages.push({ id: 'after-migration' }); store.save(migrated);
  fs.writeFileSync(file, 'broken');
  t.mock.method(console, 'warn', () => {});
  assert.deepEqual(store.load(data.id).messages, migrated.messages);
  assert.deepEqual(new Store(store.dir).loadAll()[0].messages, migrated.messages);
  assert.equal(JSON.parse(read(file)).messageStorage, 'jsonl');
});

test('a live space recreates its missing first metadata snapshot without losing the existing journal', () => {
  const { store, data, file, log } = fixture();
  store.save(data);
  fs.unlinkSync(file);
  data.messages.push({ id: 'two' });
  store.save(data);
  assert.deepEqual(rows(log).map(r => r.message.id), ['a', 'two']);
  assert.deepEqual(new Store(store.dir).load(data.id).messages, data.messages);
});

test('orphaned metadata backups and damaged middle/trailing message records recover independently', t => {
  const { store, data, file, log } = fixture();
  store.save(data);
  data.title = 'rotate'; store.save(data);
  data.messages.push({ id: 'b', text: 'later' }); store.save(data);
  const [a, b] = rows(log).map(r => JSON.stringify(r));
  fs.writeFileSync(log, [a, '{"v":2,"op":"invalid"}', b, '{"truncated"'].join('\n'));
  fs.unlinkSync(file);
  const warn = t.mock.method(console, 'warn', () => {});
  const recovered = store.loadAll()[0];
  assert.deepEqual(recovered.messages, data.messages);
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(store.recoveryIssues.at(-2).quarantine, null);
  assert.equal(read(store.recoveryIssues.at(-1).quarantine).split('\n').length, 4);
  assert.equal(rows(log).length, 2);
  recovered.messages.push({ id: 'c' });
  fs.truncateSync(log, fs.statSync(log).size - 1); // valid final row without a newline
  store.save(recovered);
  assert.deepEqual(rows(log).map(r => r.message.id), ['a', 'b', 'c']);
  fs.copyFileSync(log, log + '.bak');
  fs.writeFileSync(log, '{"bad"');
  assert.deepEqual(store.load(data.id).messages, recovered.messages);
  assert.equal(store.recoveryIssues.at(-1).source, 'backup');
  fs.unlinkSync(log);
  assert.deepEqual(store.load(data.id).messages, recovered.messages);
});

test('async snapshots coalesce; loadAll and synchronous flush see the latest buffered state', async () => {
  const { store, data, log } = fixture();
  store.save(data);
  const pending = [];
  for (const text of ['two', 'three', 'four']) { data.messages[0].text = text; pending.push(store.saveAsync(data)); }
  data.messages[0].text = 'mutated after queue';
  await store.flush();
  await Promise.all(pending);
  assert.deepEqual(rows(log).map(r => r.message.text), ['one', 'four']);
  const buffered = store.saveAsync(data);
  assert.equal(store.loadAll()[0].messages[0].text, 'mutated after queue');
  await buffered;
  assert.equal(rows(log).length, 3);
});

// Keep the caller on the synchronous stack while the independent writer reaches disk.
function waitForDisk(predicate) {
  const deadline = Date.now() + 5000, delay = new Int32Array(new SharedArrayBuffer(4));
  while (!predicate() && Date.now() < deadline) Atomics.wait(delay, 0, 0, 1);
  assert.ok(predicate(), 'background write reached disk');
}

test('sync publication wins over an append delivered while the event loop is occupied', async () => {
  const { store, data, log } = fixture();
  store.save(data);
  const size = fs.statSync(log).size;
  data.messages.push({ id: 'stale', text: 'discarded progress' });
  const stale = store.saveAsync(data);
  await Promise.resolve();
  waitForDisk(() => fs.statSync(log).size > size);
  data.messages.pop();
  data.messages[0].text = 'synchronous';
  store.save(data);
  await stale;
  assert.deepEqual(store.load(data.id).messages, data.messages);
  assert.ok(!read(log).includes('stale'));
});

for (const action of ['flushSync', 'remove']) {
  test(action + ' supersedes background metadata publication', async () => {
    const { store, data, file } = fixture();
    store.save(data);
    const prefix = path.basename(file) + '.';
    data.title = 'stale metadata'.repeat(100_000);
    const writing = store.saveAsync(data);
    await Promise.resolve();
    waitForDisk(() => list(store.dir, prefix).length > 0);
    data.title = 'latest';
    const queued = store.saveAsync(data);
    store[action](data.id);
    await Promise.all([writing, queued, store.flush()]);
    if (action === 'remove') assert.deepEqual(store.loadAll(), []);
    else assert.equal(store.load(data.id).title, 'latest');
    assert.ok(!fs.readdirSync(store.dir).some(name => name.endsWith('.tmp')));
  });
}

test('shutdown flushes streaming progress and deleting a shared workspace removes its private journal artifacts', async () => {
  const space = makeSpace(tempDir());
  space.data.messages.push({ id: 'progress', kind: 'ai', text: 'progress' });
  const writing = space.saveAsync();
  space.shutdown();
  assert.equal(new Store(space.store.dir).load(space.id).messages.at(-1).text, 'progress');
  await writing;
  const other = makeSpace(tempDir());
  other.ws.writeRaw('keep.txt', 'baseline');
  other.ws.acceptCopy('keep.txt');
  other.writeFile('keep.txt', 'shared');
  other.ws.writeRaw('keep.txt', 'external');
  other.ws.begin();
  assert.ok(fs.existsSync(other.ws.blobsDir));
  other.data.title = 'backup'; other.save();
  for (const suffix of ['messages.jsonl.bak', 'history.jsonl.bak', 'history.jsonl.corrupt.1', 'orphan.tmp']) {
    fs.writeFileSync(path.join(other.dir, suffix), 'fixture');
  }
  fs.writeFileSync(other.store.file(other.id) + '.corrupt.1', 'fixture');
  const usedDirs = new Set([physicalPath(other.dir), physicalPath(other.workspacePath)]);
  other.hooks.folderInUse = p => usedDirs.has(physicalPath(p));
  await other.remove();
  assert.deepEqual(fs.readdirSync(other.dir), ['files']);
  assert.deepEqual(list(other.store.dir, other.id + '.json'), []);
  assert.equal(read(path.join(other.workspacePath, 'keep.txt')), 'external');
});
// Mixed generations: an older journal can coexist with newer cursors, archived
// originals or references in the append-only memory store.
for (const source of ['metadata', 'message', 'state', 'archive', 'entry', 'retract', 'recap', 'target', 'compacted']) {
  test('message numbering reserves the high-water mark from ' + source + ' before numbering legacy messages', () => {
    const space = makeSpace(tempDir()), data = structuredClone(space.data);
    data.nextSeq = source === 'metadata' ? 101 : 2;
    data.memoryAuto = false;
    data.recap.uptoSeq = source === 'recap' ? 100 : 7;
    data.recapTargetSeq = source === 'target' ? 100 : 9;
    data.lastCompactedSeq = source === 'compacted' ? 100 : 8;
    if (source === 'state') space.memory.setLastSeq(100);
    if (source === 'archive') space.memory.archive([{ seq: 100, kind: 'user', text: 'reserved' }]);
    if (source === 'entry' || source === 'retract') {
      space.memory.append([{ type: 'fact', text: 'previous timeline', source: { messages: [2, source === 'entry' ? 100 : 6] } }]);
      space.memory.retract(1, { seqAt: source === 'retract' ? 100 : 6 });
    }
    space.store.save(data);
    const max = source === 'message' ? 100 : 3;
    const messages = [{ id: 'known', seq: max, kind: 'user', text: 'earlier' }, { id: 'legacy', kind: 'ai', text: 'unnumbered' }];
    fs.writeFileSync(space.store.logFile(space.id), messages.map(message => JSON.stringify({ v: 2, op: 'upsert', message })).join('\n') + '\n');
    const store = new Store(space.store.dir);
    const restored = new Space(store.load(space.id), { store, registry: space.registry, dataDir: path.dirname(store.dir) });
    assert.deepEqual(restored.data.messages.map(m => m.seq), [max, 101]);
    assert.equal(restored.data.nextSeq, 102);
    assert.deepEqual([restored.data.recap.uptoSeq, restored.data.recapTargetSeq, restored.data.lastCompactedSeq],
      [data.recap.uptoSeq, data.recapTargetSeq, data.lastCompactedSeq].map(n => Math.min(max, n)));
    assert.equal(restored.memoryBacklog().needsRecap, false);
    if (source === 'archive') assert.match(restored.memory.readMessage(100), /reserved/);
  });
}

test('new inputs reach a resumed member after journal rollback, and undo refuses a conflicting file from the newer timeline', async () => {
  const space = makeSpace(tempDir(), { maxTurns: 1 });
  space.data.memoryAuto = false;
  const id = space.data.members[0].id;
  space.registry.runTurn = async () => ({ text: 'original reply', sessionId: 'fixture-session' });
  await space.userMessage('first question', [], { only: id });
  await Promise.all([...space.pendingOperations]);
  const log = space.store.logFile(space.id), oldLog = fs.readFileSync(log);
  space.writeFile('project.md', 'base\n');
  const [edit] = space.writeFile('project.md', 'first edit\n');
  const history = fs.readFileSync(space.ws.historyLogFile);
  await space.userMessage('lost turn', [], { only: id });
  await Promise.all([...space.pendingOperations]);
  space.writeFile('project.md', 'newer conflicting edit\n');
  const seen = space.data.memberState[id].seen;
  fs.writeFileSync(log, oldLog);
  fs.writeFileSync(space.ws.historyLogFile, history);
  const store = new Store(space.store.dir);
  const restored = new Space(store.load(space.id), { store, registry: space.registry, dataDir: path.dirname(store.dir) });
  assert.ok(seen > restored.data.messages.length);
  assert.equal(restored.data.memberState[id].seen, restored.data.messages.length);
  const prompts = [];
  restored.registry.runTurn = async (_engine, opts) => { prompts.push(opts); return { text: 'caught up', sessionId: opts.sessionId }; };
  await restored.userMessage('question after rollback', [], { only: id });
  await Promise.all([...restored.pendingOperations]);
  assert.equal(prompts[0].sessionId, 'fixture-session');
  assert.match(prompts[0].prompt, /question after rollback/);
  assert.throws(() => restored.undo(edit.id), { conflict: true });
  assert.equal(restored.ws.read('project.md'), 'newer conflicting edit\n');
});
