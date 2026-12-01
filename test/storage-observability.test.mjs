import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/app-server.mjs';
import { Space } from '../src/space.mjs';
import { Store } from '../src/store.mjs';
import { apiRequest, beginTask, makeSpace, settleSpace, tempDir, testInChinese as test, until } from './helpers.mjs';

test('failed saves share a backoff, recover automatically, and start the next failure at two seconds', t => {
  const space = makeSpace(tempDir());
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const errors = [];
  space.on('event', ev => { if (ev.type === 'storage_error') errors.push(ev.error); });
  let blocked = true;
  const save = space.store.save.bind(space.store);
  const writes = t.mock.method(space.store, 'save', data => {
    if (blocked) throw new Error('disk full');
    save(data);
  });
  space.data.title = 'in memory';
  space.save();
  assert.deepEqual(space.toJSON().saveError, { message: 'disk full', source: 'space', at: Date.now() });
  assert.deepEqual(errors[0], space.saveError);
  assert.equal(space.listItem().saveError, true);
  space.save();
  for (const delay of [2000, 5000, 15000, 30000, 30000]) {
    const before = writes.mock.callCount();
    t.mock.timers.tick(delay - 1);
    assert.equal(writes.mock.callCount(), before);
    t.mock.timers.tick(1);
    assert.equal(writes.mock.callCount(), before + 1);
  }
  blocked = false;
  t.mock.timers.tick(30000);
  assert.equal(errors.at(-1), null);
  assert.equal(space.toJSON().saveError, null);
  assert.equal(space.listItem().saveError, false);
  assert.equal(space.store.load(space.id).title, 'in memory');
  const before = writes.mock.callCount();
  t.mock.timers.tick(60000);
  assert.equal(writes.mock.callCount(), before);
  blocked = true;
  space.save();
  blocked = false;
  t.mock.timers.tick(2000);
  assert.equal(space.saveError, null);
});

test('async save failures are visible and late completions cannot override a newer checkpoint', async t => {
  const space = makeSpace(tempDir());
  const write = Promise.withResolvers();
  const asyncSave = t.mock.method(space.store, 'saveAsync', async () => { throw new Error('async write'); });
  await space.saveAsync();
  assert.equal(space.saveError.message, 'async write');
  asyncSave.mock.mockImplementation(() => write.promise);
  const stale = space.saveAsync();
  space.save();
  assert.equal(space.saveError, null);
  write.reject(new Error('stale failure'));
  await stale;
  assert.equal(space.saveError, null);
  assert.equal(space.saveRetry, null);

  const done = Promise.withResolvers();
  asyncSave.mock.mockImplementation(() => done.promise);
  const older = space.saveAsync();
  t.mock.method(space.store, 'save', () => { throw new Error('newer failure'); });
  space.save();
  done.resolve();
  await older;
  assert.equal(space.saveError.message, 'newer failure');
  space.shutdown();
  assert.equal(space.saveRetry, null);
});

async function sseEvents(t, server, url) {
  const res = await fetch(server.url + url + '/events', { headers: { 'X-Sepio-Token': server.token }, signal: AbortSignal.timeout(10000) });
  assert.equal(res.status, 200);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  let buffer = '';
  return async type => {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end < 0) {
        const { value, done } = await reader.read();
        assert.ok(!done, 'SSE ended before ' + type);
        buffer += value;
      } else {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!block.startsWith('data: ')) continue;
        const ev = JSON.parse(block.slice(6));
        if (ev.type === type) return ev;
      }
    }
  };
}

test('SSE publishes failures and recovery, reconnect restores the banner, and manual retry saves immediately', async t => {
  const dataDir = tempDir();
  const server = await startServer({ port: 0, dataDir, mock: true });
  t.after(() => server.close());
  const api = async (...args) => {
    const res = await apiRequest(server, ...args);
    assert.ok(res.ok, res.statusText);
    return res.json();
  };
  const { id } = await api('/api/spaces', 'POST', { members: [{ engine: 'codex', name: 'Alice' }] });
  const url = '/api/spaces/' + id, event = await sseEvents(t, server, url);
  assert.equal((await event('snapshot')).space.saveError, null);
  const original = Store.prototype.save;
  let blocked = true;
  t.mock.method(Store.prototype, 'save', function (data) {
    if (blocked && data.id === id) throw new Error('locked');
    return original.call(this, data);
  });
  await api(url, 'PATCH', { title: 'retained title' });
  const failure = (await event('storage_error')).error;
  assert.equal(failure.message, 'locked');
  assert.equal((await api('/api/spaces'))[0].saveError, true);
  const reconnect = await sseEvents(t, server, url);
  assert.deepEqual((await reconnect('snapshot')).space.saveError, failure);
  assert.deepEqual(server.flushAll(), server.unsavedSpaces());
  assert.equal(server.unsavedSpaces()[0].id, id);
  assert.equal((await api(url + '/control', 'POST', { action: 'retry-save' })).ok, false);
  blocked = false;
  assert.deepEqual(await api(url + '/control', 'POST', { action: 'retry-save' }), { ok: true, saveError: null });
  let recovered;
  do { recovered = await event('storage_error'); } while (recovered.error);
  assert.deepEqual(server.unsavedSpaces(), []);
  assert.equal(new Store(path.join(dataDir, 'spaces')).load(id).title, 'retained title');
});

test('history failures during begin and commit leave streaming, completion and message persistence intact', async t => {
  const space = makeSpace(tempDir(), { maxTurns: 1 });
  space.data.memoryAuto = false;
  const events = [], run = Promise.withResolvers();
  space.on('event', ev => events.push(ev));
  for (const method of ['begin', 'commit']) t.mock.method(space.ws, method, () => { throw new Error(method); });
  space.registry.runTurn = async (_id, opts) => { opts.onDelta('still streaming'); await run.promise; return { text: 'finished' }; };
  await space.userMessage('hello');
  await until(() => events.some(e => e.type === 'delta'), Boolean);
  assert.equal(space.chat.current.msg.streaming, true);
  run.resolve();
  await until(() => space.running, busy => !busy);
  const done = events.find(e => e.type === 'message_done');
  assert.equal(space.chat.current, null);
  assert.equal(done.message.streaming, false);
  assert.deepEqual(events.filter(e => e.type === 'storage_error' && e.error).map(e => [e.error.source, e.error.message]),
    [['history', 'begin'], ['history', 'commit']]);
  assert.equal(space.store.load(space.id).messages.find(m => m.id === done.message.id).text, 'finished');
});

test('history retries keep the consumed file changes and their original attribution in the message and archive', async t => {
  const space = makeSpace(tempDir(), { maxTurns: 1 });
  space.data.memoryAuto = false;
  const original = fs.openSync;
  const lock = t.mock.method(fs, 'openSync', function (file, flags, ...rest) {
    if (file === space.ws.historyLogFile && flags === 'a+') throw new Error('history locked');
    return original(file, flags, ...rest);
  });
  space.registry.runTurn = async (_id, opts) => {
    space.ws.writeRaw('note.txt', 'first version');
    opts.onWritePath('note.txt');
    space.ws.writeRaw('outside.txt', 'external');
    return { text: 'finished' };
  };
  await space.userMessage('write a note');
  await until(() => space.running, busy => !busy);
  const reply = space.data.messages.at(-1);
  assert.equal(space.saveError.source, 'history');
  lock.mock.restore();
  space.save();
  assert.equal(space.saveError, null);
  const records = space.ws.historyList();
  assert.deepEqual(records.map(e => [e.path, e.attribution, e.msgId]), [['note.txt', 'engine', reply.id], ['outside.txt', 'external', undefined]]);
  assert.equal(space.ws.change(records[0].id).after, 'first version');
  assert.equal(space.store.load(space.id).messages.at(-1).changes[0].id, records[0].id);
  assert.match(space.memory.readMessage(reply.seq), /note\.txt/);
});

test('a partial archive write leaves no published fragment and is repaired by save and by startup', t => {
  const root = tempDir(), space = makeSpace(root);
  space.data.memoryAuto = false;
  const events = [];
  space.on('event', ev => { if (ev.type === 'storage_error') events.push(ev.error); });
  const write = fs.writeFileSync, dir = path.join(space.memoryDir, 'messages');
  const lock = t.mock.method(fs, 'writeFileSync', function (file, bytes, ...args) {
    if (typeof file === 'string' && path.dirname(file) === dir) {
      write(file, 'partial', ...args);
      throw new Error('archive full');
    }
    return write(file, bytes, ...args);
  });
  space.receive({ id: 'full', kind: 'task', text: 'complete message' });
  const seq = space.data.messages[0].seq;
  assert.equal(space.saveError.source, 'archive');
  assert.equal(space.memoryService.archiveDirty, true);
  assert.ok(events.some(e => e?.message === 'archive full'));
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(space.store.load(space.id).messages[0].seq, seq);
  lock.mock.restore();
  space.save();
  assert.equal(space.memoryService.archiveDirty, false);
  assert.equal(events.at(-1), null);
  assert.match(space.memory.readMessage(seq), /complete message/);
  fs.unlinkSync(path.join(dir, seq + '.md'));
  const reopened = new Space(space.store.load(space.id), { store: space.store, registry: space.registry, dataDir: path.join(root, 'data') });
  assert.match(reopened.memory.readMessage(seq), /complete message/);
});

test('a revised decision keeps its previous archive until the failed replacement succeeds', t => {
  const space = makeSpace(tempDir());
  space.data.memoryAuto = false;
  const msg = { id: 'decision', kind: 'task', text: 'original decision' };
  space.receive(msg);
  const original = space.memory.readMessage(msg.seq);
  const lock = t.mock.method(space.memory, 'archive', () => { throw new Error('archive locked'); });
  msg.decisionRevision = 1;
  msg.text = 'revised decision';
  space.emitEvent({ type: 'message_done', message: msg });
  assert.equal(space.memory.readMessage(msg.seq), original);
  assert.equal(space.memoryService.archiveDirty, true);
  lock.mock.restore();
  space.save();
  assert.match(space.memory.readMessage(msg.seq), /revised decision/);
  assert.equal(space.saveError, null);
});

test('approved-result write errors are reported and repaired from the round without duplicating entries', t => {
  const space = makeSpace(tempDir());
  const round = { id: 'round-fixture', tasks: [{ id: 'T1', title: 'Task', status: 'approved', approvedAt: 1, attempts: [{ text: 'finished' }] }] };
  space.data.runs.push(round);
  space.run = { data: round };
  const lock = t.mock.method(space.memory, 'append', () => { throw new Error('entries locked'); });
  space.emitEvent({ type: 'run' });
  assert.equal(space.saveError.source, 'memory');
  space.save();
  assert.equal(space.saveError.message, 'entries locked');
  lock.mock.restore();
  space.save();
  space.save();
  assert.equal(space.saveError, null);
  assert.deepEqual(space.memory.entries().map(e => e.source.tasks), [['T1/1']]);
});

test('a failed direct task history commit reports the storage error and finalizes the attempt', async t => {
  const space = makeSpace(tempDir(), { access: 'run' });
  space.data.memoryAuto = false;
  t.after(() => settleSpace(space));
  space.registry.runTurn = async (_id, opts) => {
    if (opts.system.includes('这次任务协作的协调者')) return { text: JSON.stringify({ tasks: [{ id: 'T1', title: 'work', assignee: 'Alice', spec: 'work' }] }) };
    return { text: '已完成。\n结果：完成' };
  };
  const errors = [];
  space.on('event', ev => { if (ev.type === 'storage_error' && ev.error) errors.push(ev.error); });
  await beginTask(space, { objective: 'work', discuss: false });
  await until(() => space.run.data.status, s => s === 'plan_review');
  t.mock.method(space.ws, 'commit', () => { throw new Error('history locked'); });
  await space.runAction('approve-plan');
  await until(() => space.run.data.tasks[0].status, s => s === 'failed');
  const attempt = space.run.data.tasks[0].attempts[0];
  assert.ok(attempt.endedAt);
  assert.match(attempt.error, /history locked/);
  assert.ok(errors.some(e => e.source === 'history' && e.message === 'history locked'));
});

test('removal cancels a scheduled save retry and stale async errors cannot recreate the space', async t => {
  const space = makeSpace(tempDir());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = Promise.withResolvers();
  t.mock.method(space.store, 'saveAsync', () => old.promise);
  const writing = space.saveAsync();
  const save = t.mock.method(space.store, 'save', () => { throw new Error('disk full'); });
  space.save();
  assert.ok(space.saveRetry);
  await space.remove();
  old.reject(new Error('late failure'));
  await writing;
  t.mock.timers.tick(60000);
  assert.equal(space.saveRetry, null);
  assert.equal(save.mock.callCount(), 1);
  assert.equal(fs.existsSync(space.dir), false);
});
