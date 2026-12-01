import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const spaceId = '11111111-1111-4111-8111-111111111111';
const space = () => ({
  id: spaceId, kind: 'chat', title: 'Chat', workspacePath: 'work', messages: [],
  members: [{ id: 'm', engine: 'probe', name: 'Member', skills: ['review'] }],
});

// The real modules bind their handlers to the page on import. Each test supplies
// the dynamic children it exercises; replacing innerHTML replaces those nodes.
class Element extends EventTarget {
  dataset = {};
  style = {};
  classList = { toggle() {}, add() {}, remove() {} };
  querySelector() { return null; }
  querySelectorAll() { return []; }
  setAttribute() {}
  prepend() {}
  appendChild() {}
  replaceChildren() { this.innerHTML = ''; }
  focus() { document.activeElement = this; }
}
const elements = new Map();
const originalCSS = globalThis.CSS;
function element(selector) {
  if (!elements.has(selector)) elements.set(selector, new Element());
  return elements.get(selector);
}
let state, files, tasks, rightbar;
before(async () => {
  globalThis.document = Object.assign(new Element(), {
    documentElement: new Element(), querySelector: element, hasFocus: () => true, createElement: () => new Element(),
  });
  globalThis.window = new EventTarget();
  globalThis.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') };
  globalThis.matchMedia = () => ({ matches: true });
  element('#memberPop').hidden = true;
  const fetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ language: 'zh' });
    await import('../public/js/chat.js');
    ({ state } = await import('../public/js/util.js'));
    files = await import('../public/js/files.js');
    tasks = await import('../public/js/tasks.js');
    rightbar = await import('../public/js/rightbar.js');
  } finally { globalThis.fetch = fetch; }
});
after(() => {
  delete globalThis.document;
  delete globalThis.window;
  if (!originalCSS) delete globalThis.CSS;
  delete globalThis.matchMedia;
});

test('language bootstrap and JSON requests send the desktop token when available', async (t) => {
  const { initLanguage } = await import('../public/i18n.js');
  const { api } = await import('../public/js/util.js');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    requests.push({ url, headers });
    return Response.json({ language: 'zh' });
  });
  t.after(() => { delete window.desktop; });
  for (const token of ['desktop-token', '']) {
    window.desktop = { apiToken: token };
    await initLanguage();
    await api('/api/settings', { method: 'PUT', body: {} });
    const [bootstrap, settings] = requests.splice(0);
    assert.equal(bootstrap.url, '/api/app');
    assert.equal(bootstrap.headers['X-Sepio-Languages'], navigator.languages.join(','));
    assert.equal(settings.headers['Content-Type'], 'application/json');
    for (const { headers } of [bootstrap, settings]) assert.equal(headers['X-Sepio-Token'], token || undefined);
  }
});

test('MCP cards label the tool call and offer only a one-time decision', async t => {
  const { messageHtml } = await import('../public/js/chat.js');
  const { t: translate } = await import('../public/i18n.js');
  state.space = space();
  t.after(() => { state.space = null; });
  const msg = { kind: 'ai', id: 'fixture', name: 'Member', memberId: 'm', ts: 1 };
  const card = { id: 'tool', kind: 'mcp', command: 'git · echo · {}', status: 'pending', programs: ['git'], canAlways: false };
  const html = messageHtml({ ...msg, approvals: [card] });
  assert.match(html, /想调用 MCP 工具/);
  assert.match(html, /data-apd="allow"/);
  assert.match(html, /data-apd="deny"/);
  assert.doesNotMatch(html, /data-apd="always"/);
  assert.equal(translate('想调用 MCP 工具', {}, 'en'), 'Wants to use an MCP tool');
});

function editorFixture(t) {
  const body = element('#filesBody');
  const nodes = new Map();
  const add = (selector) => {
    const node = new Element();
    nodes.set(selector, node);
    return node;
  };
  Object.defineProperty(body, 'innerHTML', { configurable: true, set(html) {
    nodes.clear();
    if (!html.includes('class="editor"')) return;
    add('.ep');
    add('[data-act=save-file]');
    add('.editor-head').insertAdjacentHTML = () => {
      add('.editor-warn').remove = () => nodes.delete('.editor-warn');
      add('.editor-warn .hint');
    };
    const text = html.match(/<textarea\b[^>]*>(.*?)<\/textarea>/s);
    if (text) add('#editorText').value = text[1];
  } });
  t.after(() => {
    state.space = null;
    files.resetViews();
    rightbar.setRightbarSpace(null);
    delete body.innerHTML;
  });
  t.mock.method(body, 'querySelector', (selector) => nodes.get(selector) || null);
  const writes = [];
  let disk = '';
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'PUT') {
      const { promise, resolve } = Promise.withResolvers();
      const payload = JSON.parse(opts.body);
      writes.push({ url, payload, finish() { disk = payload.content; resolve(Response.json({})); } });
      return promise;
    }
    if (url.endsWith('/files')) return Response.json({ files: [] });
    if (url.endsWith('/history')) return Response.json([]);
    assert.ok(url.includes('/file?path='), url);
    return Response.json({ content: disk });
  });
  t.mock.method(globalThis, 'setTimeout', () => 1); // Toast expiry.
  state.space = space();
  files.resetViews();
  rightbar.setRightbarSpace(state.space);
  const open = (path, content) => {
    const view = { type: 'file', path, content, draft: content, stale: false };
    files.showView(view);
    return view;
  };
  const textarea = () => body.querySelector('#editorText');
  const type = (value) => {
    textarea().value = value;
    textarea().dispatchEvent(new Event('input'));
  };
  const save = () => textarea().dispatchEvent(Object.assign(new Event('keydown'), { key: 's', ctrlKey: true }));
  return { body, open, textarea, type, save, writes, setDisk(value) { disk = value; } };
}

test('secret history and task details display the same notice without a diff or undo action', async t => {
  const body = element('#filesBody'), diff = new Element();
  t.mock.method(body, 'querySelector', selector => selector === '.diff' ? diff : null);
  const change = { id: 'test-change', path: '.env', by: 'Member', ts: 1, sensitive: true,
    before: 'fictional before', after: 'fictional after', current: 'fictional current' };
  state.space = space();
  files.resetViews();
  rightbar.setRightbarSpace(state.space);
  t.after(() => { state.space = null; files.resetViews(); rightbar.setRightbarSpace(null); });
  files.showView({ type: 'change', ...change });
  assert.match(body.innerHTML, /data-act="undo" disabled/);
  assert.doesNotMatch(body.innerHTML, /这个文件之后又被改过/);
  assert.match(diff.innerHTML, /密钥文件不记录内容/);
  assert.doesNotMatch(diff.innerHTML, /fictional|data-index/);

  diff.innerHTML = '';
  tasks.renderTaskDiff(body, { type: 'taskdiff', taskId: 'T1', ...change });
  assert.match(diff.innerHTML, /密钥文件不记录内容/);
  assert.doesNotMatch(diff.innerHTML, /fictional|data-index/);
  const { changeCountsHtml, tr } = await import('../public/js/util.js');
  assert.equal(changeCountsHtml(change), '');
  assert.match(changeCountsHtml({ added: 3, removed: 2 }), /\+3.*−2/);
  assert.equal(tr('密钥文件不记录内容', {}, 'en'), 'Secret file contents are not recorded.');
});

test('creating a file opens the existing content on conflict without retrying a write', async t => {
  const { textarea } = editorFixture(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push([url, opts.method || 'GET']);
    if (opts.method === 'PUT') {
      assert.deepEqual(JSON.parse(opts.body), { path: 'dir/file.txt', content: '', createOnly: true });
      return Response.json({ error: 'File already exists', conflict: true }, { status: 409 });
    }
    return Response.json({ content: 'existing text' });
  });
  await files.createFile('./dir\\file.txt');
  const route = '/api/spaces/' + spaceId + '/file';
  assert.deepEqual(calls, [[route, 'PUT'], [route + '?path=dir%2Ffile.txt', 'GET']]);
  assert.equal(textarea().value, 'existing text');
});

test('Ctrl+S acknowledges only the submitted text and preserves the focused editor across file-change events', async (t) => {
  const { body, open, textarea, type, save, writes, setDisk } = editorFixture(t);
  const v = open('note.txt', 'original');
  const input = textarea();
  input.focus();
  type('v1');
  setDisk('external change');
  await files.onFilesChanged([{ path: 'note.txt' }]);
  assert.ok(body.querySelector('.editor-warn'));
  assert.equal(textarea(), input);
  save();
  save();
  type('v2');
  input.selectionStart = 1;
  input.selectionEnd = 2;
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/api/spaces/' + spaceId + '/file');
  assert.deepEqual(writes[0].payload, { path: 'note.txt', content: 'v1' });
  setDisk('v1');
  await files.onFilesChanged([{ path: 'note.txt' }]);
  writes[0].finish();
  await settle();
  assert.equal(v.content, 'v1');
  assert.equal(v.draft, 'v2');
  assert.equal(v.stale, false);
  assert.equal(body.querySelector('.editor-warn'), null);
  assert.equal(body.querySelector('.ep').textContent, 'note.txt ●');
  assert.equal(body.querySelector('[data-act=save-file]').disabled, false);
  assert.equal(textarea(), input);
  assert.equal(input.value, 'v2');
  assert.deepEqual([input.selectionStart, input.selectionEnd], [1, 2]);

  save();
  writes[1].finish();
  await settle();
  await files.onFilesChanged([{ path: 'note.txt' }]); // This notification arrived after the PUT.
  assert.equal(v.content, 'v2');
  assert.equal(body.querySelector('.ep').textContent, 'note.txt');
  assert.equal(body.querySelector('[data-act=save-file]').disabled, true);
  assert.equal(textarea(), input);
  assert.equal(document.activeElement, input);
});

test('an outstanding save follows its space and path across navigation', async (t) => {
  const { body, open, textarea, type, save, writes } = editorFixture(t);
  for (const destination of ['different file', 'different space', 'reopened file']) {
    state.space = space();
    const old = open('a.txt', 'a');
    type('v1');
    save();
    if (destination === 'different space') state.space = { ...space(), id: 'other' };
    const next = open(destination === 'different file' ? 'b.txt' : 'a.txt', 'b');
    type('my edit');
    const input = textarea();
    writes.at(-1).finish();
    await settle();
    assert.equal(old.content, 'v1');
    assert.deepEqual([next.content, next.draft], [destination === 'reopened file' ? 'v1' : 'b', 'my edit']);
    assert.equal(textarea(), input);
    assert.equal(body.querySelector('.ep').textContent, next.path + ' ●');
  }
});

test('a second explicit save waits for the first write and keeps its own snapshot', async (t) => {
  const { open, type, save, writes } = editorFixture(t);
  const v = open('notes', '');
  type('one'); save();
  type('two'); save(); save();
  type('three');
  assert.equal(writes.length, 1);
  writes[0].finish();
  await settle();
  assert.equal(v.content, 'one');
  assert.deepEqual(writes.map((w) => w.payload.content), ['one', 'two']);
  writes[1].finish();
  await settle();
  assert.deepEqual([v.content, v.draft], ['two', 'three']);
});

test('only running attempts with a numeric start tick, sharing one interval until removal or completion', (t) => {
  let now = 65_000;
  const timers = new Map();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', (fn, delay) => {
    assert.equal(delay, 10_000);
    const id = Symbol();
    timers.set(id, fn);
    return id;
  });
  t.mock.method(globalThis, 'clearInterval', (id) => timers.delete(id));
  let spans;
  const body = {
    set innerHTML(html) {
      this.html = html;
      spans = [...html.matchAll(/data-attempt-elapsed="([^"]+)">([^<]*)<\/span>/g)]
        .map(([, start, text]) => ({ dataset: { attemptElapsed: start }, textContent: text }));
    },
    querySelector: (s) => s === '[data-attempt-elapsed]' ? spans[0] : null,
  };
  t.mock.method(document, 'querySelectorAll', (s) => s === '[data-attempt-elapsed]' ? spans : []);
  state.space = space();
  const detail = { id: 'T1', title: 'Task', deps: [], status: 'running',
    attempts: [{ startedAt: 1000, endedAt: 3000 }, {}, { startedAt: 7000 }, { startedAt: 70_000 }] };
  const draw = () => tasks.renderTaskDetail(body, { detail });
  draw();
  draw();
  assert.equal(timers.size, 1);
  assert.match(body.html, /<span>2 秒<\/span>/);
  assert.match(body.html, /class="typing"><i><\/i><i><\/i><i><\/i><\/span><span data-attempt-elapsed="7000">58 秒/);
  assert.deepEqual(spans.map((el) => el.textContent), ['0 秒', '58 秒']);
  const originalSpans = spans;
  now += 10_000;
  for (const tick of timers.values()) tick();
  assert.equal(spans, originalSpans);
  assert.deepEqual(spans.map((el) => el.textContent), ['5 秒', '1.1 分钟']);
  body.innerHTML = '';
  for (const tick of timers.values()) tick();
  assert.equal(timers.size, 0);
  draw();
  assert.equal(timers.size, 1);
  detail.attempts = [{ startedAt: 7000, endedAt: now }];
  draw();
  assert.equal(timers.size, 0);
  assert.deepEqual(spans, []);
  assert.match(body.html, /<span>1.1 分钟<\/span>/);
});

const detected = [{ id: 'probe', label: 'Probe CLI', defaultName: 'Probe', kind: 'cli', logo: 'codex',
  skills: false, models: ['probe-model'], status: { ready: true, available: true } }];

test('任务选项按行保存命令，三档默认关键点停，最多修几次可设为零', async () => {
  const { taskOptionsHtml, readTaskOptions } = await import('../public/js/space-form.js');
  const html = taskOptionsHtml({ checks: ['echo first', 'echo second'], maxFixes: 0 });
  assert.match(html, /name="autonomy" value="key" checked/);
  assert.equal(html.match(/name="autonomy"/g).length, 3);
  assert.match(html, /data-opt="maxFixes"[^>]*value="0"/);
  assert.match(html, /echo first\necho second<\/textarea>/);
  const fields = { 'input[name=autonomy]:checked': { value: 'step' }, '[data-opt=checks]': { value: ' echo first\r\n\r\necho second ' },
    '[data-opt=maxFixes]': { value: '0' }, '[data-opt=maxParallel]': { value: '2' } };
  const roles = { plan: null, review: [], execute: null, verify: null };
  assert.deepEqual(readTaskOptions({ querySelector: s => fields[s] }, roles), { autonomy: 'step', checks: ['echo first', 'echo second'],
    roles, maxFixes: '0', maxParallel: '2' });
});

test('方案卡片提交编辑后的验收标准和所选命令，暂停卡片继续时携带补充，详情可展开每次的命令输出', async t => {
  const previous = state.space;
  t.after(() => { state.space = previous; });
  const task = { id: 'T1', title: '导出示例', spec: '生成一行示例', assigneeId: 'm', acceptance: ['有表头'], deps: [], attempts: [], status: 'pending' };
  const run = { id: 'sample-run', objective: '样例导出', createdAt: 100, mode: 'direct', autonomy: 'step', status: 'plan_review',
    planning: { messages: [] }, planVersion: 1, tasks: [task], acceptance: ['每行有日期'], proposedChecks: ['echo selected', 'echo ignored'] };
  state.space = { ...space(), kind: 'task', run, runs: [run] };
  // This fixture has no clarification timer.
  t.mock.method(document, 'querySelector', s => s === '#taskIntro .cq-timer' ? null : element(s));
  const intro = element('#taskIntro'), requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => { requests.push([url, JSON.parse(opts.body)]); return Response.json({}); });
  tasks.renderTaskSpace();
  assert.match(intro.innerHTML, /data-acceptance[\s\S]*每行有日期[\s\S]*待确认的新检查命令[\s\S]*echo ignored[\s\S]*<b>计划<\/b>/);
  assert.match(intro.innerHTML, /data-pe="acceptance"[^>]*>有表头/);
  t.mock.method(intro, 'querySelector', s => s === '[data-acceptance]' ? { value: '每行有日期\n每行有单位' } : null);
  t.mock.method(intro, 'querySelectorAll', s => s === '[data-command="plan"]:checked' ? [{ value: 'echo selected' }] : []);
  const send = (type, target) => {
    const ev = new Event(type);
    Object.defineProperty(ev, 'target', { value: target });
    element('#messages').dispatchEvent(ev);
  };
  send('input', { dataset: { pe: 'acceptance' }, value: '表头带日期\n列名为单位',
    closest: s => s === '[data-pi]' ? { dataset: { pi: '0' } } : null });
  const click = (data, stop) => {
    const button = { dataset: data, closest: s => s === '[data-tact]' ? button : s === '[data-stop]' ? stop : null };
    send('click', button);
  };
  click({ tact: 'approve-plan' });
  await settle();
  const endpoint = '/api/spaces/' + spaceId + '/run/';
  assert.equal(requests[0][0], endpoint + 'approve-plan');
  assert.deepEqual(requests[0][1].acceptance, ['每行有日期', '每行有单位']);
  assert.deepEqual(requests[0][1].tasks[0].acceptance, ['表头带日期', '列名为单位']);
  assert.deepEqual(requests[0][1].checks, ['echo selected']);

  Object.assign(run, { status: 'executing', paused: true, stops: [{ type: 'fix-limit', taskId: task.id, message: 'T1 已修复 3 次，验证仍未通过' }] });
  tasks.renderTaskSpace();
  assert.match(intro.innerHTML, /已修复 3 次[\s\S]*data-tact="resume"/);
  click({ tact: 'resume', task: task.id, reason: 'fix-limit' }, { querySelector: () => ({ value: '日期采用样例格式' }) });
  await settle();
  assert.deepEqual(requests[1], [endpoint + 'resume', { roundId: run.id, taskId: 'T1', type: 'fix-limit', feedback: '日期采用样例格式' }]);

  Object.assign(run, { paused: false, stops: [], hold: { at: 102 } });
  tasks.renderTaskSpace();
  assert.match(intro.innerHTML, /data-task-acceptance="T1"[^>]*>有表头/);
  t.mock.method(intro, 'querySelectorAll', s => s === '[data-task-acceptance]' ? [{ dataset: { taskAcceptance: 'T1' }, value: '列名有日期' }] : []);
  click({ tact: 'confirm-plan' });
  await settle();
  assert.equal(requests[2][0], endpoint + 'confirm-plan');
  assert.deepEqual(requests[2][1].taskAcceptance, { T1: ['列名有日期'] });

  Object.assign(task, { status: 'review', verify: [
    { at: 101, checks: [{ cmd: 'echo selected', code: 4, out: 'first <sample>' }], verdicts: [{ item: '表头带日期', result: 'fail', why: '缺少日期' }] },
    { at: 102, checks: [{ cmd: 'echo selected', code: 0, out: 'second' }], verdicts: [{ item: '表头带日期', result: 'unsure', why: '请核对显示格式' }] },
  ] });
  const body = new Element();
  tasks.renderTaskDetail(body, { detail: task });
  assert.match(body.innerHTML, /第 2 次验证[\s\S]*没法判断[\s\S]*请核对显示格式[\s\S]*第 1 次验证[\s\S]*缺少日期/);
  assert.match(body.innerHTML, /<details[^>]*><summary>[^]*?失败<\/span>[^]*?<\/summary>\s*<pre class="log">first &lt;sample&gt;<\/pre><\/details>/);
  assert.match(body.innerHTML, /data-tact="approve-task"[\s\S]*data-tact="reject-task"/);
});

test('分歧卡片要求答完每一项，提交卡片所属轮次、所选成员和自写决定', async t => {
  const { disputeHtml, updateDisputeButton } = await import('../public/js/plan-dispute.js');
  const previous = state.space;
  t.after(() => { state.space = previous; });
  const sides = [{ memberId: 'author', view: '按字母排序', why: '便于查找' }, { memberId: 'peer', view: '按日期排序', why: '方便查新' }];
  const run = { id: 'fixture-round', status: 'dispute', planning: { messages: [{ memberId: 'author', name: 'Aster' }, { memberId: 'peer', name: 'Beryl' }] },
    dispute: { items: [{ id: 'D1', topic: '<排序>', sides }, { id: 'D2', topic: '日期格式', sides }] } };
  state.space = { ...space(), kind: 'task', run };
  const html = disputeHtml(run, true);
  assert.match(html, /&lt;排序&gt;[\s\S]*Aster[\s\S]*按字母排序[\s\S]*便于查找[\s\S]*Beryl/);
  assert.equal(html.match(/data-dispute-custom/g).length, 2);
  assert.match(html, /data-tact="dispute-resolve" disabled/);
  const values = [{ side: 'peer' }, { side: '!custom', custom: ' ' }];
  const blocks = run.dispute.items.map((item, i) => ({ dataset: { disputeItem: item.id },
    querySelector: s => ({ value: s === 'input:checked' ? values[i].side : values[i].custom || '' }) }));
  const card = { dataset: { dispute: run.id }, querySelectorAll: () => blocks, querySelector: () => button };
  const button = { dataset: { tact: 'dispute-resolve' }, closest: s => s === '[data-tact]' ? button : s === '[data-dispute]' ? card : null };
  updateDisputeButton(card);
  assert.ok(button.disabled);
  values[1].custom = ' ISO 日期 ';
  updateDisputeButton(card);
  assert.equal(button.disabled, false);
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => { sent.push([url, JSON.parse(opts.body)]); return Response.json({}); });
  const click = new Event('click');
  Object.defineProperty(click, 'target', { value: button });
  element('#messages').dispatchEvent(click);
  await settle();
  assert.deepEqual(sent, [['/api/spaces/' + spaceId + '/run/dispute-resolve', {
    roundId: run.id, choices: { D1: { side: 'peer' }, D2: { custom: 'ISO 日期' } },
  }]]);
  run.dispute.resolvedAt = 100;
  run.dispute.items[0].choice = 'peer';
  run.dispute.items[1].custom = 'ISO 日期';
  const history = disputeHtml(run, false);
  assert.match(history, /已选[\s\S]*ISO 日期/);
  assert.doesNotMatch(history, /data-tact|<input|<textarea/);
});

test('改计划卡片列出保留的文件，并转义文件名', t => {
  const previous = state.space;
  t.after(() => { state.space = previous; });
  state.space = { ...space(), kind: 'task', run: { id: 'round' } };
  const html = tasks.decisionHtml({ roundId: 'round', decision: { type: 'change',
    stopped: [{ task: 'T1', title: 'Edit', keep: false, keptFiles: ['a.txt', 'x&y.txt', '.env'], unavailableFiles: ['.env'] }] } });
  assert.match(html, /这些文件你之后改过，保留了你的版本：a\.txt、x&amp;y\.txt/);
  assert.match(html, /这些文件未撤销，保留了当前版本：\.env/);
  assert.doesNotMatch(html, /改动已丢掉/);
});

test('协调者中断和出错时隐藏协议 JSON，完成的回答保留正文里的 JSON 示例', async t => {
  const { messageHtml } = await import('../public/js/chat.js');
  const previous = state.space;
  t.after(() => { state.space = previous; });
  const run = { id: 'coordinator-round' };
  state.space = { ...space(), kind: 'task', run };
  const reply = { kind: 'ai', memberId: 'm', id: 'reply', replyTo: 'question', roundId: run.id,
    name: 'Member', ts: 1, text: '这句是正文。\n```json\n{"type":"cha' };
  for (const ending of [{ interrupted: true }, { error: '连接断开' }]) {
    const html = messageHtml({ ...reply, ...ending });
    assert.match(html, /这句是正文。/);
    assert.doesNotMatch(html, /<pre>|&quot;type/);
  }
  const answer = { ...reply, decision: { type: 'answer' }, text: '示例\n```json\n{"示例": 1}\n```' };
  assert.match(messageHtml(answer), /<pre><code>\{&quot;示例&quot;: 1\}<\/code><\/pre>/);
  const html = messageHtml({ ...answer, error: '写入<失败>' });
  assert.match(html, /原判断已撤回，新判断没生效：写入&lt;失败&gt;[\s\S]*decision-redo/);
  assert.equal(html.split('写入&lt;失败&gt;').length, 2);
});

test('待议卡随条目当前状态决定能否改判，找不到条目时仍可改判', t => {
  const previous = state.space;
  t.after(() => { state.space = previous; });
  const run = { id: 'idea-round' }, item = { id: 'idea', ref: { messageId: 'other' } };
  state.space = { ...space(), kind: 'task', run, backlog: [item] };
  const card = { id: 'reply', roundId: run.id, replyTo: 'question', decision: { type: 'idea', ideaId: item.id } };
  for (const status of ['open', 'next', 'now', 'done', 'dropped']) {
    item.status = status;
    assert.equal(tasks.decisionHtml(card).includes('decision-redo'), ['open', 'next'].includes(status), status);
  }
  state.space.backlog = [];
  assert.match(tasks.decisionHtml(card), /decision-redo/);
  assert.doesNotMatch(tasks.decisionHtml({ ...card, decision: { type: 'idea', memoryId: 'rejected' } }), /decision-redo/);
});

function libraryFormFixture(t, fields = {}) {
  const form = new Element();
  form.elements = { namedItem(name) { return this[name]; } };
  for (const [key, value] of Object.entries(fields)) form.elements[key] = { value };
  const preview = new Element();
  form.querySelector = s => s === '[data-launch]' ? preview : new Element();
  const dialog = new Element(), save = new Element(), alert = new Element();
  dialog.querySelector = s => ({ form, '[type=submit]': save, '[role=alert]': alert, '[data-cancel]': new Element() })[s];
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = choice => { dialog.returnValue = choice; dialog.open = false; dialog.dispatchEvent(new Event('close')); };
  dialog.remove = () => {};
  t.mock.method(document, 'createElement', () => dialog);
  const body = document.body;
  document.body = { append() {} };
  t.after(() => { document.body = body; });
  return { form, dialog, save, alert, preview, submit: () => form.onsubmit({ preventDefault() {} }) };
}

test('无环境变量的 MCP 也先确认完整 argv、权限和来源，取消不会发起安装', async t => {
  const { installItem } = await import('../public/js/library/shared.js');
  const { esc } = await import('../public/js/util.js');
  const { dialog, submit } = libraryFormFixture(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, req) => { calls.push([url, JSON.parse(req.body)]); return Response.json({}); });
  const args = ['-y', '--registry', 'https://fixture.test/', 'fixture-package', '', 'line\nwith "quotes"', '${REGION}', '${TOKEN}', '--key=fixture-inline'];
  const item = { id:'tool', name:'Fixture', mode:'mutating', transport:'stdio', command:'fixture runner', args, envKeys:[],
    sourceUrl:'https://fixture.test/source', env:{REGION:'a b',TOKEN:'fixture-credential'} };
  const expected = ['fixture runner', ...args.slice(0,6), 'a b', '${TOKEN}', '--key=••••'];
  let installing = installItem('mcp', item);
  assert.ok(dialog.open); assert.deepEqual(calls,[]);
  assert.ok(dialog.innerHTML.includes(esc(JSON.stringify(expected))));
  assert.match(dialog.innerHTML,/会改东西/); assert.match(dialog.innerHTML,/href="https:\/\/fixture.test\/source"/);
  assert.doesNotMatch(dialog.innerHTML,/fixture-credential|fixture-inline/);
  dialog.close(); assert.equal(await installing,null); assert.deepEqual(calls,[]);
  installing = installItem('mcp', item);
  await submit(); await installing;
  assert.equal(calls[0][0],'/api/library/mcp/install');
  assert.deepEqual(calls[0][1].args,args); assert.equal(calls[0][1].mode,'mutating');
});

test('MCP 确认框实时展开普通参数，隐藏密钥，区分必填环境变量和可选请求头', async t => {
  const { installItem } = await import('../public/js/library/shared.js');
  const { dialog, form, preview, submit } = libraryFormFixture(t, { v0:'', v1:'', v2:'' });
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (_url, req) => { posts.push(JSON.parse(req.body)); return Response.json({}); });
  const fields = [{key:'REGION',required:true}, {key:'CREDENTIAL',secret:true}, {key:'X-Fixture',header:true}];
  const item = {id:'docs',name:'Docs',mode:'readonly',transport:'stdio',command:'reader',args:['--region=${REGION}','${CREDENTIAL}'],envKeys:fields};
  let installing = installItem('mcp',item);
  assert.match(dialog.innerHTML,/环境变量 · REGION · 必填/); assert.match(dialog.innerHTML,/请求头 · X-Fixture · 可选/);
  assert.match(dialog.innerHTML,/name="v0"[^>]*required/); assert.match(dialog.innerHTML,/name="v2"[^>]*type="password"/);
  assert.match(dialog.innerHTML,/只读/);
  form.elements.v0.value = 'region 2'; form.elements.v1.value = 'fictional-private'; form.elements.v2.value = 'private-header';
  form.oninput();
  assert.match(preview.innerHTML,/--region=region 2/); assert.match(preview.innerHTML,/\$\{CREDENTIAL\}/);
  assert.doesNotMatch(preview.innerHTML,/fictional-private|private-header/);
  await submit(); await installing;
  assert.deepEqual(posts[0].env,{REGION:'region 2',CREDENTIAL:'fictional-private'});
  assert.deepEqual(posts[0].headers,{'X-Fixture':'private-header'}); assert.deepEqual(posts[0].args,item.args);
  const url = 'https://fixture.test/path?token=inline-secret&view=full';
  installing = installItem('mcp',{...item,transport:'http',url});
  assert.match(dialog.innerHTML,/https:\/\/fixture.test\/path\?token=••••&amp;view=full/);
  assert.doesNotMatch(dialog.innerHTML,/inline-secret/);
  await submit(); await installing;
  assert.equal(posts[1].url,url);
});

test('GitHub 与集市 Skill 默认只装到 Sepio，显式勾选才请求本机链接', async t => {
  const { githubDialog, installItem } = await import('../public/js/library/shared.js');
  const { dialog, form, submit } = libraryFormFixture(t,{repo:'org/skills/docs'});
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, req) => { assert.equal(url,'/api/library/skills/install'); posts.push(JSON.parse(req.body)); return Response.json({}); });
  const item = { id:'docs',name:'Docs',installType:'github',repo:'fixture/skills',subdir:'docs' };
  for (const open of [githubDialog, () => installItem('skills', item)]) for (const linkToCli of [false,true]) {
    const before = posts.length, installing = open();
    assert.ok(dialog.open); assert.equal(posts.length,before);
    const checkbox = dialog.innerHTML.match(/<input[^>]*name="linkToCli"[^>]*>/)[0];
    assert.match(checkbox,/type="checkbox"/); assert.doesNotMatch(checkbox,/\bchecked\b/);
    assert.match(dialog.innerHTML,/~\/.agents\/skills 与 ~\/.claude\/skills/);
    form.elements.linkToCli = { checked:linkToCli };
    await submit(); await installing;
    assert.deepEqual(posts.at(-1),open === githubDialog ? {repo:'org/skills/docs',linkToCli} : {id:item.id,repo:item.repo,subdir:item.subdir,linkToCli});
  }
});

for (const team of [false,true]) test((team ? '团队' : '角色卡') + '的一键安装逐项确认 Skill 链接和无密钥 MCP', async t => {
  const { chooseMembers } = await import('../public/js/library/member-tools.js');
  const { dialog, form, submit } = libraryFormFixture(t);
  const skill = { id:'notes', name:'Notebook' };
  const server = { id:'reader', name:'Reader', transport:'stdio', command:'uvx', args:['fixture-reader'], mode:'readonly', envKeys:[] };
  const member = { name:'Fixture', skills:[skill.id], mcp:[server.id] };
  const row = team ? { id:'sample', members:[member] } : { id:'sample', recommendedSkills:[skill], recommendedMcp:[server] };
  const tools = { skills:[], mcp:[] }, installed = [];
  t.mock.method(globalThis,'fetch',async (url,req) => {
    const route = url.slice('/api/library/'.length);
    if (route === (team ? 'teams' : 'roles')) return Response.json([row]);
    if (route === 'extensions') return Response.json(tools);
    if (route === 'marketplace') return Response.json({skills:[skill],mcp:[server]});
    if (route === 'roles/sample/resolve') return Response.json(member);
    const group = route.split('/')[0], body = JSON.parse(req.body);
    installed.push({group,body}); tools[group].push({id:body.id,enabled:true});
    return Response.json({});
  });
  const choosing = chooseMembers(team, [], row.id);
  await settle();
  assert.match(dialog.innerHTML,/一键安装/); dialog.close('install');
  await settle();
  assert.match(dialog.innerHTML,/name="linkToCli"/); assert.deepEqual(installed,[]);
  form.elements.linkToCli = { checked:team };
  await submit(); await settle();
  assert.deepEqual(installed,[{group:'skills',body:{id:skill.id,linkToCli:team}}]);
  assert.match(dialog.innerHTML,/uvx.*fixture-reader/); assert.match(dialog.innerHTML,/只读/);
  await submit();
  const chosen = await choosing;
  assert.deepEqual(installed.map(x => x.group),['skills','mcp']);
  assert.deepEqual(chosen.members[0].skills,[skill.id]); assert.deepEqual(chosen.members[0].mcp,[server.id]);
});

test('资源库与集市提示跨空间保留，已安装卡片展示本机链接及脱敏启动摘要', async t => {
  await import('../public/js/library/extensions.js');
  await import('../public/js/library/marketplace.js');
  const { list } = await import('../public/js/slots.js');
  const skills = [false,true].map(linkedToCli => ({id:'skill-' + linkedToCli,name:'Skill',removable:true,linkedToCli}));
  const mcp = [{id:'server',name:'Server',transport:'stdio',command:'reader',args:['--token','private-card','--all']}];
  t.mock.method(globalThis, 'fetch', async url => Response.json(url.endsWith('/extensions') ? {skills,mcp} : {roles:[],teams:[],skills:[],mcp:[]}));
  for (const id of ['extensions','marketplace']) {
    const page = new Element();
    list('library').find(p => p.id === id).render(page);
    await settle();
    assert.match(page.innerHTML,/全局资源，所有空间都可以选用。删除空间后，这些资源仍会保留/);
    assert.match(page.innerHTML,/默认只存放在 Sepio 数据目录中，安装时勾选后才会链接到本机 CLI/);
    if (id === 'extensions') {
      assert.equal(page.innerHTML.match(/已链接到本机 CLI/g).length,1);
      assert.match(page.innerHTML,/reader.*--token.*••••.*--all/); assert.doesNotMatch(page.innerHTML,/private-card/);
    }
  }
});

test('编辑 MCP 换包时普通值照旧带上、密钥要重填，必填错误留在原来的表单', async t => {
  await import('../public/js/library/extensions.js');
  const { list } = await import('../public/js/slots.js');
  const server = { id: 'test-tool', name: 'Fixture', mode: 'readonly', transport: 'stdio', command: 'npx', args: ['-y', 'fixture-old'],
    env: { CUSTOM: { keyHint: '••••' }, OPTION: 'plain-fixture' }, headers: {}, secretKeys: ['CUSTOM'], removable: true, enabled: true };
  const patches = [];
  t.mock.method(globalThis, 'fetch', async (_url, req) => {
    if (req.method === 'GET') return Response.json({ skills: [], mcp: [server] });
    const patch = JSON.parse(req.body);
    patches.push(patch);
    return patch.env.CUSTOM ? Response.json({}) : Response.json({ error: '请填写 CUSTOM' }, { status: 400 });
  });
  const { form, dialog, save, alert, preview, submit } = libraryFormFixture(t, { ...server, args: '-y\nfixture-new', var0: '', var1: 'plain-fixture' });
  form.elements.args.defaultValue = server.args.join('\n');
  form.elements.clear0 = form.elements.clear1 = { checked: false };

  const page = new Element();
  list('library').find(p => p.id === 'extensions').render(page);
  await settle();
  const button = { dataset: { lib: 'edit', id: server.id }, closest() { return this; } };
  const editing = page.onclick({ target: button });
  assert.match(dialog.innerHTML, /name="var1" value="plain-fixture"/);
  assert.match(preview.innerHTML,/npx.*-y.*fixture-new/);
  await submit();
  assert.ok(dialog.open);
  assert.equal(alert.textContent, '请填写 CUSTOM');
  assert.equal(alert.hidden, false);
  assert.equal(save.disabled, false);
  assert.deepEqual(patches[0].env, { OPTION: 'plain-fixture' });
  assert.deepEqual(patches[0].secretKeys, []);
  assert.deepEqual(patches[0].args, ['-y', 'fixture-new']);
  form.elements.var0.value = 'fictional replacement';
  form.oninput(); assert.doesNotMatch(preview.innerHTML,/fictional replacement/);
  await submit();
  await editing;
  assert.equal(dialog.open, false);
  assert.deepEqual(patches[1].env, { CUSTOM: 'fictional replacement', OPTION: 'plain-fixture' });
  assert.deepEqual(patches[1].secretKeys, ['CUSTOM']);
  assert.deepEqual(patches[1].args, patches[0].args);
});

test('四个分工控件保持点选顺序，成员移除后相应阶段恢复默认', async () => {
  const { roleEditor } = await import('../public/js/task-roles.js');
  const members = ['甲', '乙', '丙'].map((name, i) => ({ id: 'member-' + i, name }));
  const box = new Element();
  box.querySelector = () => ({ focus() {}, querySelector: () => ({ focus() {} }) });
  const editor = roleEditor(box, members, {}, () => members[0].id);
  assert.deepEqual(editor.roles, { plan: null, review: null, execute: null, verify: null });
  assert.equal(box.innerHTML.match(/data-stage=/g).length, 4);
  const change = (stage, id, type) => {
    const ev = new Event('change');
    Object.defineProperty(ev, 'target', { value: { value: id, type, checked: true, closest: () => ({ dataset: { stage } }) } });
    box.dispatchEvent(ev);
  };
  change('plan', 'member-1', 'select-one');
  change('execute', 'member-2', 'checkbox');
  change('execute', 'member-0', 'checkbox');
  change('review', '!none', 'checkbox');
  change('verify', 'member-2', 'select-one');
  assert.deepEqual(editor.roles, { plan: 'member-1', review: [], execute: ['member-2', 'member-0'], verify: 'member-2' });
  members.pop();
  editor.draw();
  assert.deepEqual(editor.roles, { plan: 'member-1', review: [], execute: null, verify: null });
});

test('唯一审阅人改为起草人后回到协调者决定，含引号和反斜杠的成员仍能聚焦', async t => {
  const { roleEditor } = await import('../public/js/task-roles.js');
  const originalFocus = document.activeElement;
  t.after(() => { document.activeElement = originalFocus; });
  const id = 'b"\\id', box = new Element(), group = new Element(), checkbox = new Element();
  const members = [{ id: 'a', name: '甲' }, { id, name: '乙' }];
  let coordinator = 'a';
  box.querySelector = () => group;
  group.querySelector = selector => selector === `input[value="${CSS.escape(id)}"]` ? checkbox : null;
  const editor = roleEditor(box, members, {}, () => coordinator);
  const change = (stage, value, type) => {
    const event = new Event('change');
    Object.defineProperty(event, 'target', { value: { value, type, checked: true, closest: () => ({ dataset: { stage } }) } });
    box.dispatchEvent(event);
  };
  change('review', id, 'checkbox');
  assert.deepEqual(editor.roles.review, [id]);
  assert.equal(document.activeElement, checkbox);
  change('plan', id, 'select-one');
  assert.equal(editor.roles.review, null);
  change('plan', '', 'select-one');
  change('review', id, 'checkbox');
  coordinator = id;
  editor.draw();
  assert.equal(editor.roles.review, null);
});

test('重绘澄清卡后用转义的选项值找回输入焦点和光标', t => {
  const previous = state.space, focused = document.activeElement;
  t.after(() => { state.space = previous; document.activeElement = focused; rightbar.setPanelBadge('plan', null); });
  const id = 'Q"\\1', run = { id: 'focus', status: 'clarifying', objective: '写目录', tasks: [], planning: { messages: [] },
    clarify: { questions: [{ id, text: '哪个馆区？' }] } };
  state.space = { ...space(), kind: 'task', run };
  const intro = element('#taskIntro'), old = new Element(), next = new Element();
  old.dataset.keep = 'cq-focus-' + id;
  old.selectionStart = 1;
  old.selectionEnd = 3;
  old.focus();
  const select = t.mock.fn();
  next.setSelectionRange = select;
  t.mock.method(intro, 'querySelector', sel => sel === `[data-keep="${CSS.escape(old.dataset.keep)}"]` ? next : null);
  t.mock.method(document, 'querySelector', sel => sel === '#taskIntro .cq-timer' ? null : element(sel));
  tasks.renderTaskSpace();
  assert.equal(document.activeElement, next);
  assert.deepEqual(select.mock.calls[0].arguments, [1, 3]);
});

test('round history, plan selection and idle or archived controls use the selected round', async (t) => {
  const { renderComposer } = await import('../public/js/chat.js');
  const { renderSpaceList } = await import('../public/js/sidebar.js');
  const { list } = await import('../public/js/slots.js');
  const previous = { space: state.space, spaces: state.spaces };
  t.after(() => Object.assign(state, previous));
  const task = { id: 'T1', title: '上轮子任务', status: 'approved', deps: [], attempts: [], changes: [{ path: 'a.txt' }] };
  const first = { id: 'round-a', objective: '样例目录\n补充目标', status: 'done', closed: true, settle: 'kept',
    createdAt: 100, planning: { messages: [] }, tasks: [task, { ...task, id: 'T2' }] };
  const current = { ...first, id: 'round-b', objective: '索引', status: 'executing', closed: false, settle: undefined,
    tasks: [{ ...task, title: '本轮子任务', status: 'failed' }] };
  const sp = state.space = { ...space(), kind: 'task', run: current, runs: [first, current] };
  const oldMessage = { id: 'sample-message', kind: 'user', text: '旧版样例', ts: 100 };
  const history = tasks.roundHistoryHtml(sp, [oldMessage], new Set());
  assert.match(history, /data-history-round="round-a"\s*>/);
  assert.match(history, /第 1 轮 · 样例目录<\/span><small>未合并 · 1 个文件/);
  assert.match(history, /旧版样例[\s\S]*第 2 轮 · 索引/);
  assert.match(tasks.roundHistoryHtml(sp, [], new Set([first.id])), /data-history-round="round-a" open/);

  const panel = list('panels', { space: sp }).find(p => p.id === 'plan');
  const body = { insertAdjacentHTML(_, html) { this.innerHTML = html + this.innerHTML; } };
  state.files.views.plan = null;
  panel.render(body);
  assert.match(body.innerHTML, /value="round-b" selected/);
  assert.match(body.innerHTML, /本轮子任务/);
  assert.doesNotMatch(body.innerHTML, /上轮子任务/);
  const change = new Event('change');
  Object.defineProperty(change, 'target', { value: { matches: () => true, value: first.id } });
  element('#filesBody').dispatchEvent(change);
  panel.render(body);
  assert.match(body.innerHTML, /上轮子任务/);
  assert.doesNotMatch(body.innerHTML, /本轮子任务|data-tact="(?:retry-task|finish)"/);

  current.closed = true;
  const proposal = { id: 'sample-proposal', roundId: current.id, decision: { type: 'propose', objective: '整理索引' } };
  assert.doesNotMatch(tasks.decisionHtml({ ...proposal, roundId: first.id }), /data-tact=/);
  assert.match(tasks.decisionHtml(proposal), /start-proposal[\s\S]*edit-proposal/);
  renderComposer();
  assert.equal(element('.composer-box').hidden, false);
  assert.match(element('#input').placeholder, /下一轮.*协调者/);
  sp.archived = true;
  renderComposer();
  assert.equal(element('.composer-box').hidden, true);
  assert.doesNotMatch(tasks.decisionHtml(proposal), /data-tact=/);
  state.spaces = [sp];
  renderSpaceList();
  assert.match(element('#spaceList').innerHTML, /data-archives aria-expanded="false"[\s\S]*hidden[\s\S]*data-restore=/);
});

test('startup routes on the spaces response and the pending probe updates the open space and popover', async (t) => {
  const engines = Promise.withResolvers();
  const spaces = Promise.withResolvers();
  const requests = [];
  const sp = { ...space(), saveError: { message: 'disk full', at: 1, source: 'space' } };
  const notices = [], app = state.app;
  state.app = { ...app, corruptSpaces: 2, recoveredSpaces: 3, settingsCorrupt: { source: 'reset', quarantine: 'settings.json.corrupt.1' } };
  t.after(() => { state.app = app; });
  t.mock.method(element('#toasts'), 'appendChild', el => notices.push(el.textContent));
  t.mock.method(globalThis, 'setTimeout', () => 1);
  globalThis.location = { hash: '#/space/' + sp.id };
  globalThis.EventSource = class { constructor(url) { this.url = url; } close() {} };
  globalThis.MutationObserver = class { observe() {} };
  globalThis.innerWidth = 1024;
  t.after(() => {
    delete globalThis.location; delete globalThis.EventSource; delete globalThis.MutationObserver; delete globalThis.innerWidth;
  });
  t.mock.method(globalThis, 'setInterval', () => 1);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push(url);
    if (url === '/api/engines') return engines.promise;
    if (url === '/api/spaces') return spaces.promise;
    if (url.endsWith('/control')) {
      assert.deepEqual(JSON.parse(opts.body), { action: 'retry-save' });
      return Response.json({ ok: true, saveError: null });
    }
    if (url.endsWith('/files')) return Response.json({ files: [] });
    if (url.endsWith('/context')) return Response.json({});
    assert.ok(url.endsWith('/history'), url);
    return Response.json([]);
  });
  state.space = null;
  await import('../public/app.js');
  assert.equal(state.enginesLoaded, false);
  assert.deepEqual(requests, ['/api/engines', '/api/spaces']);
  assert.match(element('#engineSummary').textContent, /正在检测/);
  spaces.resolve(Response.json([sp]));
  await settle();
  assert.equal(state.es?.url, '/api/spaces/' + sp.id + '/events');
  assert.match(notices.join('\n'), /2 个空间未能打开/);
  assert.match(notices.join('\n'), /已恢复 3 个空间/);
  assert.match(notices.join('\n'), /settings\.json\.corrupt\.1/);
  state.es.onmessage({ data: JSON.stringify({ type: 'snapshot', space: sp }) });
  assert.equal(element('#storageWarning').hidden, false);
  assert.equal(element('#storageReason').textContent, 'disk full');
  state.es.onmessage({ data: JSON.stringify({ type: 'storage_error', error: null }) });
  assert.equal(element('#storageWarning').hidden, true);
  state.es.onmessage({ data: JSON.stringify({ type: 'storage_error', error: sp.saveError }) });
  element('#retrySave').dispatchEvent(new Event('click'));
  await settle();
  assert.ok(requests.includes('/api/spaces/' + sp.id + '/control'));
  assert.equal(element('#storageWarning').hidden, true);
  const bar = element('#membersBar');
  assert.match(bar.innerHTML, /Member/);
  assert.doesNotMatch(bar.innerHTML, /不支持 skill\/MCP|has-logo/);
  const chip = { dataset: { id: 'm' }, getBoundingClientRect: () => ({ left: 0, bottom: 20 }) };
  const click = new Event('click');
  Object.defineProperty(click, 'target', { value: { closest: () => chip } });
  bar.dispatchEvent(click);
  const pop = element('#memberPop');
  assert.equal(pop.hidden, false);
  assert.match(pop.innerHTML, /正在检测/);
  assert.doesNotMatch(pop.innerHTML, /暂不支持|还不能用/);

  engines.resolve(Response.json(detected));
  await settle();
  assert.equal(state.enginesLoaded, true);
  assert.match(bar.innerHTML, /<small>不支持 skill\/MCP<\/small>/);
  assert.match(bar.innerHTML, /has-logo/);
  assert.match(pop.innerHTML, /probe-model/);
  assert.doesNotMatch(pop.innerHTML, /正在检测/);
  assert.match(element('#spaceList').innerHTML, /has-logo/);
  assert.equal(element('#engineSummary').innerHTML, '');
});

test('an open connections page updates its pending badges when the first probe settles', async (t) => {
  const engines = Promise.withResolvers();
  const settings = { paths: {}, gemini: { keyCorrupt: true }, providers: [{ id: 'p', name: 'Provider', keyCorrupt: true }], customAcp: [{ id: 'test', name: 'ACP' }] };
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === '/api/engines') return engines.promise;
    assert.equal(url, '/api/settings');
    return Response.json(settings);
  });
  state.space = null;
  state.enginesLoaded = false;
  state.engines = [];
  const { refreshEngines } = await import('../public/js/engines.js');
  const pending = refreshEngines();
  await import('../public/js/settings/connections.js');
  const { list } = await import('../public/js/slots.js');
  const connections = list('settings').find((s) => s.id === 'connections');
  t.after(() => connections.dispose());
  const panel = new Element();
  await connections.render(panel);
  assert.match(panel.innerHTML, /Provider/);
  assert.equal(panel.innerHTML.match(/密钥无法解密，需要重新填写/g)?.length, 2);
  assert.match(panel.innerHTML, /正在检测/);
  assert.doesNotMatch(panel.innerHTML, /未安装|不可用/);
  engines.resolve(Response.json(detected));
  await pending;
  assert.match(panel.innerHTML, /Probe CLI/);
  assert.match(panel.innerHTML, /conn-state ok">可用/);
  assert.doesNotMatch(panel.innerHTML, /正在检测/);
});

class AccessGroup extends Element {
  set innerHTML(html) {
    this.html = html;
    this.radios = [...html.matchAll(/<input\b[^>]*name="access"[^>]*>/g)].map(([input]) => ({
      value: input.match(/\bvalue="([^"]+)"/)[1], checked: /\bchecked\b/.test(input),
    }));
  }
  get innerHTML() { return this.html; }
}

function modalFixture(t) {
  const shown = [];
  class Dialog extends Element {
    fields = new Map();
    querySelector(s) {
      if (s === 'input[name=access]:checked') return this.fields.get('#nsAccess')?.radios.find((r) => r.checked) || null;
      if (!this.fields.has(s)) this.fields.set(s, s === '#nsAccess' ? new AccessGroup() : new Element());
      return this.fields.get(s);
    }
    close() { this.open = false; }
    showModal() { this.open = true; shown.push(this); }
    cloneNode() { return new Dialog(); }
    replaceWith(dialog) { elements.set('#modal', dialog); }
  }
  elements.set('#modal', new Dialog());
  t.after(() => elements.delete('#modal'));
  return shown;
}

function clickTaskAction(dataset) {
  const button = { dataset, isConnected: true, closest: selector => selector === '[data-tact]' ? button : null };
  const event = new Event('click');
  Object.defineProperty(event, 'target', { value: button });
  button.click = () => element('#messages').dispatchEvent(event);
  button.click();
  return button;
}

test('定义文件暂停卡可看差异，敏感文件只列名称，确认携带当前卡片和轮次', async t => {
  const previous = state.space, shown = modalFixture(t);
  t.after(() => { rightbar.setPanelBadge('plan', null); state.space = previous; });
  const stop = { type: 'check-defs', taskId: 'T1', at: 123, message: 'T1 的检查命令定义文件有改动，等你确认',
    files: ['package.json', '.npmrc'], diffFiles: ['package.json'] };
  const run = { id: 'definition-run', objective: '样例', status: 'executing', autonomy: 'auto', mode: 'direct', paused: true,
    planning: { messages: [] }, tasks: [], stops: [stop] };
  state.space = { ...space(), kind: 'task', run, runs: [run] };
  t.mock.method(document, 'querySelector', s => s === '#taskIntro .cq-timer' ? null : element(s));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push([url.split('/').at(-1), JSON.parse(opts.body)]);
    return Response.json(url.endsWith('/check-def-diff') ? { path: 'package.json', before: 'before', after: '<after>' } : {});
  });
  tasks.renderTaskSpace();
  const html = element('#taskIntro').innerHTML;
  assert.match(html, /定义文件有改动[\s\S]*data-tact="check-def-diff"[^>]*data-file="package.json"[\s\S]*<li>.npmrc<\/li>/);
  assert.match(html, /data-reason="check-defs" data-at="123">确认并继续/);
  clickTaskAction({ tact: 'check-def-diff', task: 'T1', file: 'package.json' });
  await settle();
  assert.match(shown[0].innerHTML, /package\.json[\s\S]*&lt;after&gt;/);
  shown[0].querySelector('[data-close]').onclick();
  clickTaskAction({ tact: 'resume', task: 'T1', reason: 'check-defs', at: '123' });
  await settle();
  assert.deepEqual(requests, [
    ['check-def-diff', { roundId: run.id, taskId: 'T1', file: 'package.json' }],
    ['resume', { roundId: run.id, taskId: 'T1', type: 'check-defs', at: 123 }],
  ]);
});

test('失败卡片点重新规划，有文字时连同附件发送意见，留空时直接重试', async t => {
  const { attachmentDraft } = await import('../public/js/attachments.js');
  const previous = state.space, input = element('#input'), value = input.value, focus = document.activeElement;
  const run = { id: 'review-retry', status: 'failed', tasks: [] };
  state.space = { ...space(), kind: 'task', run };
  const draft = attachmentDraft(state.space.id);
  draft.items.push({ id: 'sample-index', name: '索引.txt', kind: 'file' });
  t.after(() => { draft.items = []; state.space = previous; input.value = value; document.activeElement = focus; });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push([url, JSON.parse(opts.body)]);
    return Response.json({});
  });
  input.value = '按馆区分组';
  clickTaskAction({ tact: 'replan' });
  await settle();
  assert.equal(input.value, '');
  clickTaskAction({ tact: 'replan' });
  await settle();
  assert.deepEqual(requests, [
    [`/api/spaces/${spaceId}/messages`, { text: '按馆区分组', attachments: ['sample-index'] }],
    [`/api/spaces/${spaceId}/run/replan`, { roundId: run.id }],
  ]);
});

test('确认计划和查看定义文件改动在请求期间禁用，失败和成功后恢复，连点只打开一个对比框', async t => {
  const previous = state.space, shown = modalFixture(t);
  t.after(() => { state.space = previous; });
  const stop = { type: 'check-defs', taskId: 'T1', files: ['package.json'] };
  state.space = { ...space(), kind: 'task', run: { id: 'confirm-round', stops: [stop] } };
  t.mock.method(element('#taskIntro'), 'querySelector', sel => sel === '[data-acceptance]' ? { value: '有日期' } : null);
  const pending = [];
  t.mock.method(globalThis, 'setTimeout', () => 1);
  t.mock.method(globalThis, 'fetch', () => {
    const request = Promise.withResolvers();
    pending.push(request);
    return request.promise;
  });
  for (const tact of ['confirm-plan', 'check-def-diff']) {
    const count = pending.length;
    const button = clickTaskAction({ tact, task: 'T1', file: 'package.json' });
    assert.equal(button.disabled, true);
    button.click();
    assert.equal(pending.length, count + 1);
    pending.at(-1).resolve(Response.json({ error: '请求失败' }, { status: 400 }));
    await settle();
    assert.equal(button.disabled, false);
    button.click();
    button.click();
    assert.equal(pending.length, count + 2);
    pending.at(-1).resolve(Response.json({ before: 'old', after: 'new' }));
    await settle();
    assert.equal(button.disabled, false);
  }
  assert.equal(shown.length, 1);
});

test('合并弹窗收到分支预检错误后关闭并提示', async t => {
  const previous = state.space, shown = modalFixture(t);
  t.after(() => { state.space = previous; });
  const run = { id: 'merge-target', mode: 'git', status: 'done', git: { baseBranch: 'main', intBranch: 'sepio-fixture' },
    tasks: [{ status: 'approved' }] };
  const message = '当前是 other 分支，这一轮的目标是 main。切回 main 后再合并，或者手动合并分支 sepio-fixture。';
  state.space = { ...space(), kind: 'task', run };
  const requests = [], messages = [];
  t.mock.method(element('#toasts'), 'appendChild', el => messages.push(el.textContent));
  t.mock.method(globalThis, 'setTimeout', () => 1);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push([url.split('/').at(-1), JSON.parse(opts.body)]);
    return Response.json({ error: message }, { status: 400 });
  });
  clickTaskAction({ tact: 'merge' });
  await settle();
  assert.equal(shown[0].open, false);
  assert.deepEqual(messages, [message]);
  assert.deepEqual(requests, [['draft-commit', { roundId: run.id }]]);
});

test('space forms share the initial probe and a dismissed loading dialog stays closed', async (t) => {
  const shown = modalFixture(t);
  const engines = Promise.withResolvers();
  let probes = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === '/api/engines') { probes++; return engines.promise; }
    assert.equal(url, '/api/library/extensions');
    return Response.json({ skills: [], mcp: [] });
  });
  state.space = space();
  state.engines = [];
  state.enginesLoaded = false;
  const { refreshEngines } = await import('../public/js/engines.js');
  const { openNewSpaceModal, openSpaceSettings } = await import('../public/js/space-form.js');
  const startup = refreshEngines();
  const settings = openSpaceSettings();
  assert.match(element('#modal').innerHTML, /空间设置/);
  element('#modal').querySelector('[data-act=close]').onclick();
  const creation = openNewSpaceModal();
  assert.equal(shown.length, 2);
  for (const dialog of shown) assert.match(dialog.innerHTML, /正在检测 AI 连接/);
  assert.equal(probes, 1);
  engines.resolve(Response.json(detected));
  await Promise.all([startup, settings, creation]);
  assert.equal(shown.length, 3);
  const dialog = element('#modal');
  assert.equal(dialog.open, true);
  assert.match(dialog.innerHTML, /id="nsCreate"/);
  assert.match(dialog.querySelector('#nsMembers').innerHTML, /Probe CLI/);
  assert.doesNotMatch(dialog.querySelector('#nsMembers').innerHTML, /还不能用|未就绪/);
});

function assertAccessGroup(group, kind, selected) {
  const task = kind === 'task';
  assert.deepEqual(group.radios.map((r) => r.value), task ? ['edit', 'run', 'full'] : ['read', 'edit', 'run', 'full']);
  assert.deepEqual(group.radios.filter((r) => r.checked).map((r) => r.value), [selected]);
  const runChoice = group.innerHTML.match(/name="access" value="run"[\s\S]*?<\/label>/)[0];
  const chatCopy = '还能运行命令，每条命令先问你';
  const taskCopy = '支持无人值守命令的引擎可在子任务中直接运行命令。Pi 子任务可用文件工具和只读 MCP。';
  assert.ok(runChoice.includes(task ? taskCopy : chatCopy));
  assert.ok(!runChoice.includes(task ? chatCopy : taskCopy));
}

test('settings for an existing read-only task default to its persisted permission', async () => {
  const { accessChoices } = await import('../public/js/space-form.js');
  const group = new AccessGroup();
  group.innerHTML = accessChoices('read', 'task', { existing: true });
  assert.deepEqual(group.radios.filter(r => r.checked).map(r => r.value), ['read']);
});

test('the new-space form updates permissions on kind changes and when reopening with saved read access', async (t) => {
  modalFixture(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: (key) => key === 'lastAccess' ? JSON.stringify('read') : null },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === '/api/engines') return Response.json(detected);
    assert.equal(url, '/api/library/extensions');
    return Response.json({ skills: [], mcp: [] });
  });
  const { openNewSpaceModal } = await import('../public/js/space-form.js');
  await openNewSpaceModal();
  const dialog = element('#modal');
  assert.match(dialog.innerHTML, /id="nsAccess"/);
  const group = dialog.querySelector('#nsAccess');
  const changeKind = (value) => {
    const event = new Event('change');
    Object.defineProperty(event, 'target', { value: { name: 'kind', value } });
    dialog.dispatchEvent(event);
  };
  assertAccessGroup(group, 'chat', 'read');
  changeKind('task');
  assertAccessGroup(group, 'task', 'edit');
  changeKind('chat');
  assertAccessGroup(group, 'chat', 'edit');
  for (const radio of group.radios) radio.checked = radio.value === 'run';
  changeKind('task');
  assertAccessGroup(group, 'task', 'run');
  changeKind('chat');
  assertAccessGroup(group, 'chat', 'run');

  await openNewSpaceModal({ kind: 'task' });
  assertAccessGroup(element('#modal').querySelector('#nsAccess'), 'task', 'edit');
});

test('space settings and CLI member badges describe run access for the current kind', async (t) => {
  await import('../public/js/space-tabs.js');
  const { list } = await import('../public/js/slots.js');
  const { renderMembersBar } = await import('../public/js/chat.js');
  const general = list('spaceTabs').find((tab) => tab.id === 'general');
  const previous = { engines: state.engines, space: state.space };
  t.after(() => Object.assign(state, previous));
  state.engines = detected;
  for (const kind of ['chat', 'task']) {
    state.space = { ...space(), kind, access: 'run' };
    const panel = new AccessGroup();
    general.render(panel, { space: state.space, onSave() {} });
    assertAccessGroup(panel, kind, 'run');
    renderMembersBar();
    assert.equal(element('#membersBar').innerHTML.includes('不能运行命令'), kind === 'chat');
  }
});

test('scheduling a task from chat displays and submits the task template permissions', async (t) => {
  await import('../public/js/schedules.js');
  const { list } = await import('../public/js/slots.js');
  const tab = list('spaceTabs').find((entry) => entry.id === 'schedules');
  class SchedulePanel extends Element {
    fields = new Map();
    querySelector(selector) {
      if (!this.fields.has(selector)) this.fields.set(selector, new SchedulePanel());
      return this.fields.get(selector);
    }
    replaceChildren(child) { this.firstChild = child; }
  }
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  t.after(() => { tab.dispose(); delete globalThis.MutationObserver; });
  t.mock.method(document, 'createElement', (tag) => {
    assert.equal(tag, 'form');
    const form = new SchedulePanel();
    form.elements = { at: { value: '2035-01-01T09:00' }, amount: new Element(), message: { value: '' }, goal: { value: 'Draft notes' } };
    return form;
  });
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (opts.method === 'POST') {
      assert.equal(url, '/api/schedules');
      writes.push(JSON.parse(opts.body));
      return Response.json({});
    }
    assert.equal(url, '/api/schedules?spaceId=' + spaceId);
    return Response.json([]);
  });
  for (const [sourceAccess, taskAccess, description] of [
    ['read', 'edit', '可以阅读和修改文件'], ['run', 'run', 'Pi 子任务可用文件工具和只读 MCP'],
  ]) {
    const panel = new SchedulePanel();
    panel.hidden = true; // Keep the live schedule feed closed while exercising the editor.
    tab.render(panel, { space: { ...space(), access: sourceAccess } });
    panel.querySelector('.schedule-add').onclick();
    const form = panel.querySelector('[data-editor]').firstChild;
    const taskButton = { dataset: { segment: 'action' }, value: 'task', hasAttribute: () => false };
    form.onclick({ target: { closest: () => taskButton } });
    assert.ok(form.innerHTML.includes(description));
    form.onsubmit({ preventDefault() {} });
    await settle();
    const [saved] = writes.splice(0);
    assert.equal(saved.spaceId, spaceId);
    assert.equal(saved.action.type, 'task');
    assert.equal(saved.action.template.access, taskAccess);
  }
});

test('待议面板的未读点、来源、批量选择、卡片跳转和只读操作', async t => {
  const { list } = await import('../public/js/slots.js');
  const { refreshBacklog } = await import('../public/js/backlog.js');
  const run = { id: 'round-catalog', status: 'executing', tasks: [] };
  const sp = { ...space(), kind: 'task', run, runs: [run], archived: false, backlog: [
    { id: 'map', text: '画馆区地图', source: 'user', status: 'open' },
    { id: 'label', text: '订正书签', source: 'member', status: 'open', ref: { taskId: 'T2', memberName: 'Codex' } },
    { id: 'index', text: '编索引', source: 'user', status: 'next' },
  ] };
  assert.ok(!list('panels', { space: space() }).some(p => p.id === 'backlog'));
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v),
  } });
  const savedCss = globalThis.CSS;
  globalThis.CSS ??= { escape: String };
  t.after(() => {
    state.space = null;
    rightbar.setRightbarSpace(null);
    if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage); else delete globalThis.localStorage;
    if (!savedCss) delete globalThis.CSS;
  });
  const body = element('#filesBody'), root = new Element(), rows = new Element(), batch = new Element();
  const details = new Element(), summary = new Element(), processed = new Element(), card = new Element();
  details.querySelector = sel => sel === 'summary' ? summary : processed;
  card.closest = sel => sel === 'details' ? details : null;
  card.scrollIntoView = () => {};
  batch.dataset.idea = 'batch';
  batch.closest = sel => sel === '[data-idea]' ? batch : sel === '[data-backlog]' ? root : null;
  root.querySelector = sel => ({ '[data-idea-list]': rows, '[data-handled]': details,
    '[data-idea="batch"]': batch, '[data-idea-id="index"]': card })[sel] || null;
  const checked = [];
  root.querySelectorAll = sel => sel === '[data-idea-check]:checked' ? checked : [];
  t.mock.method(body, 'querySelector', sel => {
    const key = body.innerHTML?.match(/data-backlog="([^"]+)"/)?.[1];
    if (sel !== '[data-backlog]' || !key) return null;
    Object.assign(root.dataset, { backlog: key, round: run.id });
    return root;
  });
  const dispatch = (node, type, target) => {
    const event = new Event(type);
    Object.defineProperty(event, 'target', { value: target });
    node.dispatchEvent(event);
  };
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    writes.push([url, JSON.parse(opts.body)]);
    return Response.json({});
  });
  rightbar.toggleRightbar(false);
  state.space = sp;
  rightbar.setRightbarSpace(sp);
  refreshBacklog(sp);
  assert.equal(rightbar.rightbarAlert(), true);
  rightbar.showPanel('backlog');
  assert.equal(rightbar.rightbarAlert(), false);
  assert.match(rows.innerHTML, /你说的[\s\S]*成员发现 · T2 · Codex/);
  assert.doesNotMatch(rows.innerHTML, /编索引/);
  assert.match(processed.innerHTML, /编索引/);
  assert.ok(!details.open);
  checked.push({ value: 'map' }, { value: 'label' });
  dispatch(body, 'change', { matches: sel => sel === '[data-idea-check]', closest: sel => sel === '[data-backlog]' ? root : null });
  assert.equal(batch.textContent, '下一轮做（2）');
  dispatch(body, 'click', batch);
  await settle();
  assert.deepEqual(writes, [[`/api/spaces/${sp.id}/run/idea-next`, { roundId: run.id, ids: ['map', 'label'] }]]);
  rightbar.toggleRightbar(false);
  refreshBacklog(sp);
  assert.equal(rightbar.rightbarAlert(), false);
  const message = { id: 'card', roundId: run.id, replyTo: 'user', decision: { type: 'idea', ideaId: 'index' } };
  assert.match(tasks.decisionHtml(message), /data-open-idea="index"[\s\S]*记进待议[\s\S]*decision-redo/);
  dispatch(element('#messages'), 'click', { closest: sel => sel === '[data-open-idea]' ? { dataset: { openIdea: 'index' } } : null });
  assert.equal(rightbar.currentPanel(), 'backlog');
  assert.equal(details.open, true);
  assert.equal(document.activeElement, card);
  const { openSpace, closeStream, messageHtml } = await import('../public/js/chat.js');
  globalThis.EventSource = class { close() {} };
  t.after(() => { closeStream(); delete globalThis.EventSource; delete document.getElementById; });
  openSpace(sp.id);
  sp.messages.push({ ...message, kind: 'ai', name: 'Member', ts: 1 }, { id: 'ordinary', kind: 'user' });
  const rendered = new Element(), updated = [];
  rendered.contains = () => false;
  rendered.outerHTML = messageHtml(sp.messages[0]);
  document.getElementById = id => { updated.push(id); return rendered; };
  const drop = { dataset: { idea: 'drop' }, closest: sel => ({
    '[data-idea]': drop, '[data-backlog]': root, '[data-idea-id]': { dataset: { ideaId: 'index' } },
  })[sel] };
  dispatch(body, 'click', drop);
  await settle();
  assert.deepEqual(writes.at(-1), [`/api/spaces/${sp.id}/run/idea-drop`, { roundId: run.id, id: 'index' }]);
  state.es.onmessage({ data: JSON.stringify({ type: 'backlog', items: sp.backlog.map(i => i.id === 'index' ? { ...i, status: 'dropped' } : i) }) });
  assert.deepEqual(updated, ['m-card']);
  assert.match(rendered.outerHTML, /已记为不做/);
  assert.doesNotMatch(rendered.outerHTML, /decision-redo/);
  assert.match(processed.innerHTML, /编索引[\s\S]*不做/);
  run.closed = true;
  refreshBacklog(sp, true);
  assert.match(rows.innerHTML, /data-idea="now" disabled/);
  sp.archived = true;
  refreshBacklog(sp, true);
  assert.doesNotMatch(rows.innerHTML, /data-idea-check|data-idea="(?:next|now|drop)"/);
  assert.doesNotMatch(body.innerHTML, /class="idea-add"/);
  assert.doesNotMatch(tasks.decisionHtml(message), /decision-redo/);
});

test('资源库收进设置页导航，旧 #/library 路由兼容转入设置', async t => {
  await import('../public/js/settings/general.js');
  await import('../public/js/library/roles.js');
  await import('../public/js/library/extensions.js');
  const { pageRoute, showPage, hidePage, currentPage } = await import('../public/js/pages.js');
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="libraryBtn"/);
  assert.deepEqual(pageRoute('#/library'), { page: 'settings', id: 'roles' });
  assert.deepEqual(pageRoute('#/library/extensions'), { page: 'settings', id: 'extensions' });
  assert.deepEqual(pageRoute('#/settings/roles'), { page: 'settings', id: 'roles' });

  const previousLocation = globalThis.location;
  const previousHistory = globalThis.history;
  const replaced = [];
  globalThis.location = { hash: '#/library/extensions' };
  globalThis.history = { replaceState(_s, _t, url) { replaced.push(url); globalThis.location.hash = url; } };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ skills: [], mcp: [] }));
  t.after(() => {
    hidePage();
    if (previousLocation === undefined) delete globalThis.location; else globalThis.location = previousLocation;
    if (previousHistory === undefined) delete globalThis.history; else globalThis.history = previousHistory;
  });

  assert.equal(showPage('settings', 'extensions'), true);
  assert.equal(currentPage(), 'settings');
  assert.deepEqual(replaced, ['#/settings/extensions']);
  const nav = element('#pageView').innerHTML;
  assert.match(nav, /class="page-nav-group"[^>]*>资源库</);
  assert.match(nav, /href="#\/settings\/general"/);
  assert.match(nav, /href="#\/settings\/roles"/);
  assert.match(nav, /href="#\/settings\/extensions"[^>]*aria-current="page"/);
});

test('紧凑密度切换、代码块复制头与侧栏空间筛选正常工作', async (t) => {
  const { applyDensity, getDensity, md } = await import('../public/js/util.js');
  const { renderSpaceList } = await import('../public/js/sidebar.js');
  const prevStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
  const prevSpaces = state.spaces;
  t.after(() => {
    applyDensity('comfortable');
    state.spaces = prevSpaces;
    element('#spaceSearch').value = '';
    element('#spaceSearch').dispatchEvent(new Event('input'));
    const allPill = { dataset: { sf: 'all' }, closest: s => s === '[data-sf]' ? allPill : null };
    const ev = new Event('click');
    Object.defineProperty(ev, 'target', { value: allPill });
    element('#spaceKindFilter').dispatchEvent(ev);
    if (prevStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevStorage;
  });

  assert.equal(getDensity(), 'comfortable');
  assert.equal(applyDensity('compact'), 'compact');
  assert.equal(document.documentElement.dataset.density, 'compact');
  assert.equal(getDensity(), 'compact');
  assert.equal(applyDensity('comfortable'), 'comfortable');
  assert.equal(document.documentElement.dataset.density, undefined);

  const codeHtml = md('```js\nconst a = 1;\n```');
  assert.match(codeHtml, /class="code-block"[\s\S]*class="code-lang">js<\/span>[\s\S]*data-copy-code[\s\S]*<pre><code>const a = 1;<\/code><\/pre>/);

  state.spaces = [{ id: 's1', kind: 'chat', title: 'Alpha', preview: 'hello', updatedAt: Date.now() }];
  renderSpaceList();
  assert.equal(element('#sideFilter').hidden, true);

  state.spaces = [
    { id: 's1', kind: 'chat', title: 'Alpha', preview: 'hello', updatedAt: Date.now() },
    { id: 's2', kind: 'task', title: 'Beta', preview: 'world', updatedAt: Date.now() },
  ];
  renderSpaceList();
  assert.equal(element('#sideFilter').hidden, false);
  assert.match(element('#spaceList').innerHTML, /Alpha[\s\S]*Beta/);

  element('#spaceSearch').value = 'beta';
  element('#spaceSearch').dispatchEvent(new Event('input'));
  assert.match(element('#spaceList').innerHTML, /Beta/);
  assert.doesNotMatch(element('#spaceList').innerHTML, /Alpha/);

  element('#spaceSearch').value = '';
  element('#spaceSearch').dispatchEvent(new Event('input'));
  const chatPill = { dataset: { sf: 'chat' }, closest: s => s === '[data-sf]' ? chatPill : null };
  const ev = new Event('click');
  Object.defineProperty(ev, 'target', { value: chatPill });
  element('#spaceKindFilter').dispatchEvent(ev);
  assert.match(element('#spaceList').innerHTML, /Alpha/);
  assert.doesNotMatch(element('#spaceList').innerHTML, /Beta/);
});

test('新建空间直接展开原更多选项，confirmDialog 替代系统原生 confirm 弹窗', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { confirmDialog } = await import('../public/js/util.js');
  const formSrc = await readFile(new URL('../public/js/space-form.js', import.meta.url), 'utf8');
  assert.doesNotMatch(formSrc, /class="more-opts"/);
  assert.match(formSrc, /data-list="models-/);

  const appended = [];
  const origBody = document.body;
  const origCreate = document.createElement;
  document.body = { appendChild(node) { appended.push(node); } };
  document.createElement = () => {
    const dlg = new Element();
    dlg.close = () => { dlg.closed = true; };
    dlg.remove = () => { dlg.removed = true; };
    dlg.showModal = () => { dlg.opened = true; };
    return dlg;
  };
  t.after(() => { document.body = origBody; document.createElement = origCreate; });

  const p1 = confirmDialog('确认删除？', { title: '删除', confirm: '删除', danger: true });
  const dlg1 = appended.at(-1);
  assert.equal(dlg1.opened, true);
  assert.match(dlg1.innerHTML, /confirm-body[\s\S]*确认删除？[\s\S]*btn primary danger/);
  const okEv = new Event('click');
  Object.defineProperty(okEv, 'target', { value: { closest: (s) => s === '[data-act]' ? { dataset: { act: 'ok' } } : null } });
  dlg1.dispatchEvent(okEv);
  assert.equal(await p1, true);
  assert.equal(dlg1.removed, true);

  const p2 = confirmDialog('放弃修改？');
  const dlg2 = appended.at(-1);
  const cancelEv = new Event('cancel', { cancelable: true });
  dlg2.dispatchEvent(cancelEv);
  assert.equal(await p2, false);
  assert.equal(dlg2.removed, true);
});
