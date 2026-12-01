import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testInChinese as test, tempDir } from './helpers.mjs';
import { withLanguage } from '../src/i18n.mjs';
import { openMemory } from '../src/memory/store.mjs';
import { estimateTokens, tokenize } from '../src/memory/tokens.mjs';

const fact = { type: 'fact', text: '演示文件存在', source: { files: ['demo.js'] } };
const sms = { type: 'decision', origin: 'user', text: '登录用短信验证码', reason: '目标用户多数没有邮箱',
  source: { messages: [128], tasks: ['T3'] }, related: [7, 15], topics: ['登录'] };
const line = '#12 [决定·你定的] 登录用短信验证码——目标用户多数没有邮箱（出处：消息 128、任务 T3；相关：#7、#15）';
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

test('条目递增、只追加，派生状态和更正不回写到原行', (t) => {
  const dir = path.join(tempDir(t), 'memory');
  const mem = openMemory(dir);
  const initial = mem.append(Array.from({ length: 11 }, () => fact));
  assert.deepEqual(initial.map((e) => e.id), Array.from({ length: 11 }, (_, i) => i + 1));
  const [entry] = mem.append([sms]);
  assert.ok(entry.addedAt > 0);
  const prefix = read(dir, 'entries.jsonl');
  assert.ok(!prefix.includes('"status"'));
  assert.equal(mem.render({ layer: 1 }), line);
  const [next] = mem.append([{ ...sms, text: '登录改回短信', supersedes: [12] }]);
  assert.equal(next.id, 13);
  assert.ok(read(dir, 'entries.jsonl').startsWith(prefix));
  assert.deepEqual([mem.get(12).status, mem.get(12).by], ['superseded', 13]);
  assert.ok(!mem.active().some((e) => e.id === 12));
  const rows = mem.entries();
  assert.throws(() => rows[11].source.messages.pop(), TypeError);
  assert.deepEqual(openMemory(dir).get(12).source.messages, [128]);
  assert.deepEqual(mem.corrections(12), ['#13 取代 #12：登录改回短信']);
  assert.deepEqual(mem.corrections(13), []);
  assert.ok(read(dir, 'memory.md').includes(line + '〔已被 #13 取代〕'));
});

test('空快照、连续查询和本地写入复用条目与状态文件的快照', (t) => {
  const dir = path.join(tempDir(t), 'memory'), first = openMemory(dir);
  const reads = t.mock.method(fs, 'readFileSync');
  assert.strictEqual(first.entries(), first.entries());
  assert.equal(first.lastSeq, 0);
  assert.equal(first.lastSeq, 0);
  assert.equal(fs.existsSync(dir), false);
  first.append([sms]);
  first.setLastSeq(12);
  assert.equal(first.get(1).text, sms.text);
  assert.equal(first.lastSeq, 12);
  assert.equal(reads.mock.callCount(), 0);

  const mem = openMemory(dir);
  for (let i = 0; i < 3; i++) {
    assert.equal(mem.entries().length, 1);
    assert.equal(mem.active()[0], mem.get(1));
    assert.equal(mem.search('短信')[0].entry.id, 1);
    assert.match(mem.render({ layer: 1 }), /登录用短信验证码/);
    assert.equal(mem.lastSeq, 12);
  }
  mem.append([fact]);
  mem.retract(1);
  mem.setLastSeq(15);
  mem.compact();
  assert.equal(mem.get(1).status, 'retracted');
  assert.equal(mem.latestId, 3);
  assert.equal(mem.lastSeq, 15);
  assert.equal(mem.compactedAt, 3);
  assert.deepEqual(reads.mock.calls.map((call) => path.basename(call.arguments[0])), ['entries.jsonl', 'state.json']);
});

test('外部追加、同长度状态改写和文件删除在下次访问可见', (t) => {
  const dir = tempDir(t), mem = openMemory(dir);
  const entriesFile = path.join(dir, 'entries.jsonl'), stateFile = path.join(dir, 'state.json');
  assert.deepEqual(mem.entries(), []);
  assert.equal(mem.lastSeq, 0);
  const appendExternal = (id) => fs.appendFileSync(entriesFile, JSON.stringify({ ...fact, id }) + '\n');
  appendExternal(4);
  assert.equal(mem.get(4).text, fact.text);
  appendExternal(7);
  assert.equal(mem.append([sms])[0].id, 8);
  appendExternal(10);
  assert.equal(mem.retract(10).control.id, 11);
  assert.deepEqual(mem.active().map((e) => e.id), [4, 7, 8]);

  mem.setLastSeq(12);
  // NTFS 上紧邻的写入可能获得相同时间戳，显式设置同一毫秒内两个不同的 mtime。
  const second = 1700000000;
  fs.utimesSync(stateFile, second, second + 0.0001);
  assert.equal(mem.lastSeq, 12);
  fs.writeFileSync(stateFile, JSON.stringify({ ...mem.state(), lastSeq: 15 }));
  fs.utimesSync(stateFile, second, second + 0.0007);
  assert.equal(mem.lastSeq, 15);

  fs.unlinkSync(entriesFile);
  fs.unlinkSync(stateFile);
  assert.deepEqual(mem.entries(), []);
  assert.equal(mem.latestId, 0);
  assert.equal(mem.lastSeq, 0);
  appendExternal(2);
  assert.equal(mem.latestId, 2);
});

test('本地写入和重开得到的快照都深冻结，并与传入的对象隔离', (t) => {
  const mem = openMemory(tempDir(t));
  const entry = { ...sms, source: { messages: [1], lines: ['1/12'], tasks: ['T3'], files: ['a.js'] }, files: ['a.js'],
    supersedes: [], resolves: [], conflicts: [], attempt: { model: 'demo' }, proposed: { text: '提议' } };
  mem.append([entry]);
  entry.source.messages.push(2);
  for (const rows of [mem.entries(), openMemory(mem.dir).entries()]) {
    const [e] = rows;
    assert.throws(() => rows.pop(), TypeError);
    assert.throws(() => { e.status = 'resolved'; }, TypeError);
    assert.throws(() => { e.source.messages = []; }, TypeError);
    assert.throws(() => { e.attempt.model = 'other'; }, TypeError);
    assert.throws(() => { e.proposed.text = ''; }, TypeError);
    for (const list of [e.source.messages, e.source.lines, e.source.tasks, e.source.files, e.files, e.topics, e.related, e.supersedes, e.resolves, e.conflicts]) {
      assert.throws(() => list.push(3), TypeError);
    }
    assert.deepEqual(e.source.messages, [1]);
    assert.deepEqual(e.source.lines, ['1/12']);
  }
  const { control } = mem.retract(1);
  assert.throws(() => control.retracts.pop(), TypeError);
});

test('memory.md 内容相同跳过写盘，文件缺失则重建', (t) => {
  const mem = openMemory(tempDir(t)), file = path.join(mem.dir, 'memory.md');
  const renames = t.mock.method(fs, 'renameSync');
  const writes = () => renames.mock.calls.filter((call) => call.arguments[1] === file).length;
  mem.append([fact]);
  const content = read(mem.dir, 'memory.md');
  mem.compact();
  assert.equal(writes(), 1);
  fs.unlinkSync(file);
  mem.compact();
  assert.equal(writes(), 2);
  assert.equal(read(mem.dir, 'memory.md'), content);
});

test('重开从更新的条目、整理状态或缺失的派生文件重建 memory.md', () => {
  const dir = tempDir(), mem = openMemory(dir), md = path.join(dir, 'memory.md');
  mem.append([fact]);
  fs.appendFileSync(path.join(dir, 'entries.jsonl'), JSON.stringify({ ...sms, id: 2 }) + '\n');
  fs.utimesSync(md, 100, 100);
  openMemory(dir);
  assert.match(read(dir, 'memory.md'), /登录用短信验证码/);
  mem.compact();
  const expected = read(dir, 'memory.md');
  fs.writeFileSync(md, 'stale derived file');
  fs.utimesSync(path.join(dir, 'entries.jsonl'), 100, 100);
  fs.utimesSync(md, 200, 200);
  openMemory(dir);
  assert.equal(read(dir, 'memory.md'), expected);
  fs.unlinkSync(md);
  openMemory(dir);
  assert.equal(read(dir, 'memory.md'), expected);
});

test('重整前第 1 层始终只在末尾追加，重整后按当时有效的条目重新开始', (t) => {
  const mem = openMemory(tempDir(t));
  assert.equal(mem.render(), '');
  assert.equal(mem.compactedAt, 0);
  mem.append([sms, { ...sms, text: '登录改用邮箱', supersedes: [1] }]);
  const first = mem.render({ layer: 1 });
  assert.equal(first, mem.render({ layer: 1 }));
  assert.ok(first.endsWith('#2 取代 #1：登录改用邮箱'));
  mem.append([{ ...sms, text: '以前用密码', supersededBy: 2 }]);
  assert.equal(mem.render({ layer: 1 }), first);
  assert.deepEqual(mem.compact(), { compactedAt: 3 });
  const compacted = mem.render({ layer: 1 });
  assert.ok(compacted.startsWith('#2 ['));
  assert.ok(!compacted.includes('\n'));
  mem.append([{ ...sms, text: '登录改回短信', supersedes: [2] }]);
  const after = mem.render({ layer: 1 });
  assert.ok(after.startsWith(compacted + '\n#4 ['));
  assert.ok(after.endsWith('#4 取代 #2：登录改回短信'));
  mem.append([{ ...fact, supersedes: [4] }]);
  assert.equal(mem.render({ layer: 1 }), after + '\n#5 取代 #4：演示文件存在');
  assert.deepEqual(mem.compact(), { compactedAt: 5 });
  assert.equal(mem.render({ layer: 1 }), '');
  assert.equal(openMemory(mem.dir).compactedAt, 5);
});

test('主题和任务目录只列有效项，条目详情保留双向历史和现有原话路径', (t) => {
  const mem = openMemory(tempDir(t));
  mem.append([{ ...sms, source: { messages: [128, 129] } },
    { ...sms, supersedes: [1], source: { tasks: ['T3/2', 'T1'] }, topics: ['登录', '短信'] },
    { ...fact, task: 'T3', topics: ['短信'] }, { ...sms, text: '早期方案', supersededBy: 1 },
    { ...fact, type: 'question', text: '开放注册吗？' }, { ...sms, resolves: [5], topics: [] }]);
  assert.equal(mem.get(5).status, 'resolved');
  assert.deepEqual(mem.corrections(4), ['#6 解决 #5：登录用短信验证码']);
  assert.equal(mem.render({ layer: 2 }), '### 主题\n- 登录：#2\n- 短信：#2、#3\n### 任务\n- T3：#2、#3、#6\n- T1：#2');
  mem.archive([{ seq: 128, text: '第一行\n第二行' }]);
  mem.archive([{ seq: 128, text: '不能覆盖原话' }]);
  assert.equal(mem.readMessage(128), '# 消息 128 ·  · \n\n第一行\n第二行\n');
  assert.equal(mem.readMessage(129), null);
  assert.equal(mem.readMessage('../state'), null);
  const detail = mem.render({ layer: 3, ids: [1] });
  for (const s of ['状态：已被 #2 取代', '取代了：#4', '后来被取代：#2', 'messages/128.md']) assert.ok(detail.includes(s));
  assert.ok(!detail.includes('messages/129.md'));
  assert.ok(mem.render({ layer: 3, ids: [4] }).includes('后来被取代：#1、#2'));
  assert.ok(read(mem.dir, 'memory.md').includes('〔已解决：#6〕'));
  assert.equal(mem.render({ layer: 3, ids: [999] }), '');
  assert.ok(read(mem.dir, 'memory.md').includes(mem.render()));
});

test('协调者看全局，工作者四段按编号去重，只收直接依赖的最新有效结果', (t) => {
  const mem = openMemory(tempDir(t));
  const result = { type: 'result', task: 'T1', text: '第一版接口', source: { tasks: ['T1/1'] } };
  mem.append([{ ...fact, type: 'constraint', reason: '项目要求', text: '需要离线运行' },
    { ...fact, type: 'preference', scope: 'T3' }, { ...fact, source: { tasks: ['T3/1'] } },
    result, { ...result, text: '第二版接口', source: { tasks: ['T1/2'] }, supersedes: [4] },
    { ...sms, source: { messages: [1] }, topics: ['验证码'] },
    { ...fact, files: ['src/ui.js'] }, { ...result, task: 'T2', source: { tasks: ['T2/1'] } },
    { ...fact, type: 'preference', scope: 'T9' },
    { type: 'decision', text: '规划时假设离线部署', origin: 'default', source: { tasks: ['plan'] } },
    { ...fact, confirmedBy: 'user' }]);
  const global = mem.render({ layer: 1 });
  assert.equal(mem.render({ layer: 1, task: { coordinator: true } }), global);
  assert.ok(global.includes('#9 ['));
  assert.match(global, /#10 \[决定·默认通过的\]/);
  assert.deepEqual(mem.renderWithIds({ layer: 1 }).mandatoryIds, [1, 2, 6, 9]);
  assert.deepEqual(mem.renderWithIds({ layer: 1, mandatoryOnly: true }).entryIds, [1, 2, 6, 9]);
  const view = mem.render({ layer: 1, member: { id: 'a' }, task: { id: 'T3', deps: ['T1'], files: ['src/ui.js'], text: '验证码' } });
  assert.deepEqual(view.split('\n').map((s) => s.match(/^#\d+/)?.[0] || s),
    ['### 全员都要遵守', '#1', '#6', '#10', '### 你的子任务 T3', '#2', '#3', '### 前置任务的结果', '#5', '### 相关', '#7']);
  assert.deepEqual(mem.renderWithIds({ layer: 1, task: { id: 'T3' }, mandatoryOnly: true }).entryIds, [1, 6, 10]);
  assert.ok(mem.render({ layer: 3, ids: [4] }).includes('第一版接口'));
  assert.ok(view.includes('任务 T1 第 2 次执行'));
});

test('预算计入换行和标题，有查询保留高分，无查询保留最新', (t) => {
  const mem = openMemory(tempDir(t));
  mem.append(['查询短信', '更新页面', '清空记录'].map((text) => ({ ...sms, text, topics: [], related: [] })));
  const lines = mem.render({ layer: 1 }).split('\n');
  const budget = estimateTokens(lines[0]);
  assert.equal(mem.render({ layer: 1, budget, query: '短信' }), lines[0]);
  assert.equal(mem.render({ layer: 1, budget }), lines[2]);
  assert.equal(mem.render({ layer: 1, budget: 1 }), '');
  const task = { id: 'T3', deps: [] };
  assert.equal(mem.render({ layer: 1, task, budget, query: '短信' }), '');
  const headed = '### 全员都要遵守\n' + lines[0];
  assert.equal(mem.render({ layer: 1, task, budget: estimateTokens(headed), query: '短信' }), headed);
  const pair = ['### 全员都要遵守', ...lines.slice(1)].join('\n');
  assert.equal(mem.render({ layer: 1, task, budget: estimateTokens(pair) }), pair);
  assert.ok(estimateTokens(mem.render({ layer: 1, task, budget: estimateTokens(pair) - 1 })) <= estimateTokens(pair) - 1);
});

test('中文相邻两字、英文词和罕见词权重；同分按较新的编号排', (t) => {
  assert.deepEqual(tokenize('登录方式 A 甲 HTTP_2 33 𠀀丁'), ['登录', '录方', '方式', '甲', 'http_2', '33', '𠀀丁']);
  const mem = openMemory(tempDir(t));
  mem.append([{ ...fact, text: '登录方式', reason: '较少', scope: 'api', files: ['src/Parser.js'] },
    { ...fact, text: '登录' }, { ...fact, text: '原方法 legacy' }, { ...fact, text: '登录', supersedes: [3] }]);
  assert.deepEqual(mem.search('登录 登录').map((r) => r.entry.id), [4, 2, 1]);
  assert.equal(mem.search('登录 登录')[0].score, Math.log1p(3 / 3));
  assert.deepEqual(mem.search('录方式', { limit: 1 }).map((r) => r.score), [2 * Math.log1p(3)]);
  for (const q of ['PARSER', 'api', '较少']) assert.equal(mem.search(q)[0].entry.id, 1);
  assert.deepEqual(mem.search('legacy'), []);
  assert.equal(mem.search('LEGACY', { all: true })[0].entry.status, 'superseded');
});

test('多文字分词与检索按脚本分段，归一化全角和重音，忽略单字假名助词', (t) => {
  assert.deepEqual(tokenize('CAFE\u0301 ＡＰＩ МОДУЛЬ 데이터 かな カナ ภาษา'),
    ['café', 'api', 'модуль', '데이', '이터', 'かな', 'カナ', 'ภา', 'าษ', 'ษา']);
  assert.deepEqual(tokenize('データベース サーバー コード ー'), ['デー', 'ータ', 'タベ', 'ベー', 'ース', 'サー', 'ーバ', 'バー', 'コー', 'ード']);
  assert.deepEqual(tokenize('APIの設定を保存'), ['api', '設定', '保存']);
  assert.deepEqual(tokenize('の を に は が カ 가 ก 𐐀 甲'), ['甲']);
  const mem = openMemory(tempDir(t));
  mem.append(['cafe\u0301', 'データベース', '데이터', 'ＡＰＩ', 'МОДУЛЬ', '画面の設定を保存', 'ภาษา'].map((text) => ({ ...fact, text })));
  for (const [index, query] of ['café', 'データベース', '이터', 'api', 'модуль', '設定', 'ภาษา'].entries()) {
    assert.deepEqual(mem.search(query).map((r) => r.entry.id), [index + 1]);
  }
  assert.deepEqual(mem.search('の'), []);
});

test('坏行和未写完的末行可跳过，序号、状态和日志重开后保留', (t) => {
  const dir = tempDir(t), mem = openMemory(dir);
  const warnings = t.mock.method(console, 'warn', () => {});
  mem.append([fact]);
  fs.appendFileSync(path.join(dir, 'entries.jsonl'), 'null\n{"id":12');
  assert.equal(mem.append([fact])[0].id, 2);
  assert.deepEqual(openMemory(dir).entries().map((e) => e.id), [1, 2]);
  assert.ok(warnings.mock.callCount() >= 2);
  mem.setLastSeq(8);
  mem.setLastSeq(3);
  mem.compact();
  assert.deepEqual(JSON.parse(read(dir, 'state.json')), { lastSeq: 8, compactedAt: 2, retrySeqs: [], lastRejected: [] });
  assert.equal(openMemory(dir).lastSeq, 8);
  mem.log({ at: 1 });
  mem.log({ at: 2 });
  assert.deepEqual(mem.logs(1), [{ at: 2 }]);
  assert.deepEqual(mem.logs(2), [{ at: 1 }, { at: 2 }]);
});

test('状态兼容旧文件和无效反馈；更新游标和压缩保留有界反馈及其他字段', (t) => {
  const dir = tempDir(t), file = path.join(dir, 'state.json');
  const previous = { lastSeq: 50, compactedAt: 0, other: 'keep' };
  for (const fields of [{}, { retrySeqs: '7', lastRejected: {} }]) {
    fs.writeFileSync(file, JSON.stringify({ ...previous, ...fields }));
    assert.deepEqual(openMemory(dir).state(), { ...previous, retrySeqs: [], lastRejected: [] });
  }
  const seqs = Array.from({ length: 25 }, (_, i) => i + 1);
  fs.writeFileSync(file, JSON.stringify({ ...previous, retrySeqs: ['2', -1, 0, 2.5, 1, ...seqs],
    lastRejected: [null, ' ', 42, '一', '二', '三', '四', '五', '六'] }));
  const mem = openMemory(dir);
  const feedback = { retrySeqs: seqs.slice(0, 20), lastRejected: ['一', '二', '三', '四', '五'] };
  assert.deepEqual(mem.state(), { ...previous, ...feedback });
  mem.setLastSeq(55);
  mem.setLastSeq(40);
  mem.append([fact]);
  mem.compact();
  assert.deepEqual(JSON.parse(read(dir, 'state.json')), { ...previous, ...feedback, lastSeq: 55, compactedAt: 1 });
  mem.setLastSeq(55, { retrySeqs: [3], lastRejected: ['中文'.repeat(120), 'abc'.repeat(200)] });
  const saved = openMemory(dir).state();
  assert.deepEqual(saved.retrySeqs, [3]);
  assert.ok(saved.lastRejected.length > 0 && estimateTokens(saved.lastRejected.join('\n')) <= 101);
  assert.throws(() => saved.retrySeqs.push(4), TypeError);
});

test('导入原话出处只接受字符串数组，缺少该字段的旧条目仍可读', (t) => {
  const dir = tempDir(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  const rows = [undefined, '1/1', [1], ['1/1']].map((lines, i) => ({
    ...fact, id: i + 1, source: { messages: [1], lines },
  }));
  fs.writeFileSync(path.join(dir, 'entries.jsonl'), rows.map((e) => JSON.stringify(e)).join('\n'));
  assert.deepEqual(openMemory(dir).entries().map((e) => e.id), [1, 4]);
  assert.equal(warnings.mock.callCount(), 2);
});

test('结果、否决和分歧使用固定的单行文字和出处格式', (t) => {
  const mem = openMemory(tempDir(t));
  mem.append(Array.from({ length: 17 }, () => fact));
  mem.append([{ type: 'result', task: 'T3', text: 'T3 登录页做完，改了 src/login.js', source: { tasks: ['T3/2'] } },
    fact, fact, { type: 'rejected', text: '登录不用邮箱', reason: '目标用户多数没有邮箱', source: { messages: [40] } },
    { type: 'disagreement', text: '代码现在用邮箱登录，和 #12 不一致', ask: true, source: { tasks: ['T4'] }, related: [12] }]);
  const lines = read(mem.dir, 'memory.md').split('\n');
  for (const expected of [
    '#18 [任务结果] T3 登录页做完，改了 src/login.js（出处：任务 T3 第 2 次执行）',
    '#21 [否决过] 登录不用邮箱——目标用户多数没有邮箱（出处：消息 40）',
    '#22 [分歧·问你] 代码现在用邮箱登录，和 #12 不一致（出处：任务 T4；相关：#12）',
  ]) assert.ok(lines.includes(expected));
});

test('英文渲染保留原文，翻译类型、出处、历史和目录标题', (t) => withLanguage('en', () => {
  const mem = openMemory(tempDir(t));
  mem.append([{ ...sms, importedAt: Date.UTC(2026, 10, 20) }, { ...sms, supersedes: [1] }]);
  assert.ok(mem.render({ layer: 1 }).startsWith('#1 [Decision·yours] 登录用短信验证码 — 目标用户多数没有邮箱 (source: message 128, task T3; imported on 2026-11-20; related: #7, #15)'));
  assert.ok(mem.render().includes('### Topics'));
  assert.ok(read(mem.dir, 'memory.md').includes('[replaced by #2]'));
}));

test('第四批存储：撤回控制行不撞号、两遍派生、压缩后增量投递、fit 保护与文件匹配', (t) => {
  const dir = path.join(tempDir(t), 'memory');
  const mem = openMemory(dir);
  mem.append([
    { ...sms, text: '旧决定 A', topics: ['登录'] },
    { ...sms, text: '新决定 B', supersedes: [1], topics: ['登录'] },
    { ...fact, type: 'question', text: '开放注册吗？', source: { messages: [2] } },
    { ...sms, text: '开放注册', resolves: [3], source: { messages: [3] } },
  ]);
  const r1 = mem.retract(2, { seqAt: 10 });
  assert.equal(r1.control.id, 5);
  assert.equal(mem.latestId, 5);
  // 控制行不出现在 entries / get / details 中
  assert.deepEqual(mem.entries().map((e) => e.id), [1, 2, 3, 4]);
  assert.equal(mem.get(5), undefined);
  assert.equal(mem.render({ layer: 3, ids: [5] }), '');
  assert.deepEqual(mem.lines([4, 5, 999, 1, 4]), [4, 1, 4].map((id) => mem.render({ layer: 3, ids: [id] }).split('\n')[0]));
  // 撤回取代链顶层 #2 后，#1 仍保持 superseded（不复活旧 L1）
  assert.equal(mem.get(1).status, 'superseded');
  assert.equal(mem.get(2).status, 'retracted');
  assert.equal(mem.get(2).retractedSeqAt, 10);
  // 重开后再追加不撞号
  const [next] = openMemory(dir).append([{ ...fact, text: '后续事实' }]);
  assert.equal(next.id, 6);
  // 撤回解决问题的答案 #4，#3 自动回到 active 且增量投递附注影响
  const r2 = mem.retract(4, { seqAt: 12 });
  assert.equal(r2.control.id, 7);
  assert.equal(mem.get(3).status, 'active');
  // 压缩后对旧会话 sinceId=4 仍能投递撤回行 #5 和 #7
  assert.deepEqual(mem.compact(), { compactedAt: 7 });
  const delta = mem.renderWithIds({ layer: 1, sinceId: 4 });
  assert.match(delta.text, /#5 撤回 #2/);
  assert.match(delta.text, /#7 撤回 #4（#3 重新待处理）/);
  // globalRows 裁剪时切回当前有效 L1 投影，绝不发出已失效约束却丢掉更正行
  const dir2 = path.join(tempDir(t), 'm2');
  const m2 = openMemory(dir2);
  m2.append([
    { type: 'constraint', text: '禁止外网调用 旧约束关键词', reason: '安全', source: { messages: [1] } },
    { type: 'constraint', text: '允许内网网关', reason: '已审批', supersedes: [1], source: { messages: [2] } },
  ]);
  const fullL1 = m2.render({ layer: 1 });
  assert.ok(fullL1.includes('#1 [') && fullL1.includes('#2 取代 #1'));
  assert.equal(m2.renderWithIds({ layer: 1, budget: estimateTokens(fullL1) }).text, fullL1);
  const tight = m2.renderWithIds({ layer: 1, budget: estimateTokens(fullL1.split('\n')[0]) + 5, query: '旧约束关键词' });
  assert.ok(!tight.text.includes('#1 ['), '裁剪时不得发出失效的 #1');
  assert.ok(tight.text.includes('#2 ['), '裁剪时应保留当前有效的 #2');
  // workerRows 四段保底 + attempt 试错与非前置 result 路径匹配 + memory.md 文件索引
  const dir3 = path.join(tempDir(t), 'm3');
  const m3 = openMemory(dir3);
  m3.append([
    { type: 'constraint', text: '全员硬约束', reason: '底线', source: { messages: [1] } },
    { type: 'rejected', origin: 'user', text: '不要用旧库', reason: '不安全', source: { messages: [1] } },
    { type: 'rejected', origin: 'attempt', attempt: { engine: 'codex', model: 'gpt-5' }, text: '缓存策略失败', reason: '超时', source: { tasks: ['T1/1'], files: ['src\\login.js'] } },
    { type: 'result', task: 'T8', text: 'T8 改了登录表单', source: { tasks: ['T8/1'], files: ['src/login.js'] } },
    { type: 'decision', confirmedBy: 'user', origin: 'user', text: '用户面板确认决定', reason: '拍板', source: { messages: [2] } },
    { type: 'decision', origin: 'user', scope: 'T9', text: '只属于 T9', reason: '局部', source: { tasks: ['T3/1'] } },
  ]);
  const wView = m3.render({ layer: 1, task: { id: 'T3', deps: [], files: ['./src/login.js'], text: '修改登录' } });
  assert.match(wView, /### 全员都要遵守[\s\S]*#1[\s\S]*#2[\s\S]*#5/);
  assert.match(wView, /### 相关[\s\S]*#3 \[试过走不通·gpt-5\][\s\S]*#4 \[任务结果\]/);
  assert.ok(!wView.includes('#6'), '其他 scope 的条目不得串入 T3');
  // 工作者超预算时优先保第 1 段硬约束，即使 query 命中第 4 段
  const mandatory = wView.split('\n### 相关')[0];
  const wSmall = m3.render({ layer: 1, task: { id: 'T3', deps: [], files: ['src/login.js'], text: '缓存策略失败' }, budget: estimateTokens(mandatory), query: '缓存策略失败' });
  assert.equal(wSmall, mandatory);
  // 文件索引只在 memory.md，不在第 2 层提示
  assert.ok(!m3.render({ layer: 2 }).includes('### 文件'));
  assert.ok(read(dir3, 'memory.md').includes('### 文件\n- src/login.js：#3、#4'));
});
