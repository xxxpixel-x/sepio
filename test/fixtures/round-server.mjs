import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../../src/app-server.mjs';
import { t as tr } from '../../src/i18n.mjs';
import { apiRequest, isMemoryCall, libraryFixture, MEMORY_IDLE, tempDir, until } from '../helpers.mjs';

export const members = [{ id: 'author', name: 'Aster', engine: 'codex' }, { id: 'reader', name: 'Birch', engine: 'gemini' }];

export function mockTurn(_engine, opts) {
  if (isMemoryCall(opts)) return MEMORY_IDLE;
  if (opts.system.includes(tr('tasks.planFormat'))) return { text: JSON.stringify({
    tasks: [{ id: 'T1', title: '整理目录', spec: '写一份虚构的目录', assignee: 'Aster' }],
  }) };
  if (opts.system === tr('tasks.summary', ['Aster'])) return { text: '本轮交付了一份示例目录。' };
  if (opts.system === tr('tasks.distill', ['Birch'])) return { text: '为样例目录添加主题索引。' };
  if (opts.access !== 'read') {
    fs.writeFileSync(path.join(opts.cwd, 'example.txt'), 'fictional index\n');
    return { text: '目录写好了。\n结果：完成' };
  }
  return { text: '[结束]' };
}

export async function roundServer(t, { dataDir = tempDir(), turn = mockTurn, hooks } = {}) {
  let now = Date.UTC(2026, 3, 1), callback;
  const clock = { now: () => now, setTimer(fn) { callback = fn; return fn; }, clearTimer(fn) { if (callback === fn) callback = null; } };
  const server = await startServer({ port: 0, mock: true, dataDir, clock, libraryOpts: libraryFixture(t),
    hooks: { locales: () => ['zh-CN'], ...hooks } });
  server.registry.runTurn = turn;
  t.after(() => server.close());
  async function api(route, method = 'GET', body, expected) {
    const response = await apiRequest(server, '/api' + route, method, body);
    const value = await response.json();
    if (expected != null) assert.equal(response.status, expected, JSON.stringify(value));
    else assert.ok(response.ok, JSON.stringify(value));
    return value;
  }
  const read = id => api('/spaces/' + id);
  return { server, dataDir, api, read, now: clock.now,
    async advance(ms) { now += ms; await callback(); },
    task: opts => api('/spaces', 'POST', { kind: 'task', title: '样例项目', objective: '整理虚构的索引', discuss: false, members, ...opts }),
    chat: title => api('/spaces', 'POST', { title, members, access: 'read', maxTurns: 1 }),
    action: (id, name, body = {}, expected) => api('/spaces/' + id + '/run/' + name, 'POST', body, expected),
    wait: (id, predicate) => until(() => read(id), predicate),
  };
}
