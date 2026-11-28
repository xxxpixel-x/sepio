// 任务协作模式的提示词（参考 orca 的 worker dispatch preamble：任务自包含、只做自己的事、
// 三句话报告、明确成功/失败、需要人决定时停下来问）。
import { t as tr } from './i18n.mjs';
import { fileBlockRules, filesForPrompt } from './engines/file-blocks.mjs';
import { canRun, newKey, said, keyRule, escapeTags, attachmentText } from './prompts.mjs';

const RESULT_RE = /(?:结果|Result)\s*[:：]\s*(完成|失败|需要确认|Done|Failed|Needs input)\s*[:：,，]?\s*(.*)$/i;

function roster(space) {
  return space.members.map((m) => `- @${m.name}（${m.engineLabel}${m.persona ? tr('；设定：{0}', [m.persona.replace(/\s+/g, ' ').slice(0, 80)]) : ''}）`).join('\n');
}

const modeLine = (run) => (run.mode === 'git'
  ? tr('这是一个 git 项目：每个子任务在独立的副本（git worktree）里进行，互不影响，可以同时进行；用户审查通过后才合并。会改同一批文件的子任务要么合成一个，要么设依赖。')
  : tr('这不是 git 项目：子任务会按依赖顺序一个接一个执行，直接修改共享文件夹。'));

const accessLine = (space) => (canRun(space.access)
  ? tr('成员可以在工作目录里运行命令（例如跑测试），spec 里可以要求用命令验证。')
  : tr('成员只能读写文件、不能运行命令，所以 spec 里不要要求“运行/测试来验证”，改成“检查代码/内容是否正确”。'));

export function plannerSystem(space, run, me, { clarify = false } = {}) {
  const coord = space.members.find(m => m.id === run.coordinatorId);
  const role = coord && coord.id !== me.id
    ? tr('本轮的方案起草人。你负责澄清、方案、验收标准和建议的检查命令。{0} 是协调者，负责派活、处理中途消息、改计划和总结', [coord.name])
    : tr('这次任务协作的协调者');
  const system = tr('tasks.planner', [me.name, roster(space), modeLine(run), accessLine(space), tr('tasks.planFormat'), role]) + executorRule(space, run);
  return clarify ? system + '\n\n' + tr('tasks.clarify') : system;
}

function executorRule(space, run) {
  if (!run.roles?.execute) return '';
  const names = run.roles.execute.map(id => space.members.find(m => m.id === id)?.name).filter(Boolean);
  return '\n' + tr('只把子任务分给这些成员：{0}', [names.join(tr('、'))]);
}

/** 总目标是用户写的，带上发言人标记（见 prompts.mjs）。 */
const objective = (run, key) => tr('# 总目标\n{0}', [said(key, '', run.objective, true)]);

export function placeKeyRule(parts, key) {
  const items = parts.filter(Boolean);
  const first = items.findIndex((p) => /<(?:消息|message) /.test(p));
  items.splice(first < 0 ? items.length : first, 0, keyRule(key));
  return items.join('\n\n');
}

function clarifyText(clarify, key) {
  if (clarify?.resolvedAt == null) return '';
  const lines = clarify.questions.map((q) => {
    const answer = Object.hasOwn(clarify.answers, q.id)
      ? tr('用户的回答：{0}', [said(key, '', clarify.answers[q.id], true)])
      : q.default ? tr('没回答，按默认：{0}', [escapeTags(q.default)]) : tr('没回答，按你认为最合理的处理');
    return `- ${q.id} ${escapeTags(q.text)}\n  ${answer}`;
  });
  return tr('# 规划前的澄清\n{0}', [lines.join('\n')]);
}

export function plannerPrompt(run, { feedback = [], previous = null, key = newKey(), clarify, memory = '', revision = false } = {}) {
  const parts = [escapeTags(memory)];
  if (previous) parts.push(tr('# 你之前给出的计划\n```json\n{0}\n```', [escapeTags(JSON.stringify(previous, null, 1))]));
  if (run.checks?.length) parts.push(tr('已确认的检查命令\n{0}', [escapeTags(run.checks.join('\n'))]));
  parts.push(objective(run, key));
  for (const note of run.notes || []) parts.push(said(key, '', note, true));
  const clarification = clarifyText(clarify, key);
  if (clarification) parts.push(clarification);
  if (feedback.length) parts.push(tr('# 意见\n{0}', [feedback.map((f) => said(key, f.name, f.text, f.user)).join('\n\n')]));
  if (run.dispute?.resolvedAt != null) parts.push(tr('按下列用户裁决定稿\n{0}', [disputeDecisions(run.dispute, key)]));
  parts.push(previous ? tr('根据意见修改计划，重新给出完整计划。') : tr('请给出计划。'));
  if (revision) parts.push(tr('在计划 JSON 前逐项说明采纳了哪些意见、改了什么，以及保留原方案的理由。'));
  if (clarification) parts.push(tr('按用户的回答规划。软件会将按默认处理的问题列进假设，assumptions 里不用重复。'));
  return placeKeyRule(parts, key);
}

export function reviewerSystem(space, run, me, planner) {
  return tr('tasks.reviewer', [me.name, planner.name, roster(space), modeLine(run)]) + executorRule(space, run);
}

export function reviewerPrompt(run, tasks, { key = newKey(), clarify, memory = '', acceptance = [], checks = [], assumptions = [], previous = [] } = {}) {
  return placeKeyRule([escapeTags(memory), ...previous.map(m => said(key, m.name, m.text)),
    ...(run.notes || []).map(note => said(key, '', note, true)),
    assumptions.length && tr('## 假设\n{0}', [escapeTags(assumptions.join('\n'))]),
    criteriaText(acceptance), checks.length && tr('建议的检查命令\n{0}', [escapeTags(checks.join('\n'))]),
    tr('# 计划\n{0}', [escapeTags(planText(tasks, null))]), objective(run, key),
    clarifyText(clarify, key), tr('请审阅这版方案。可以了就回复 [同意]，有问题就返回 {"ok":false,"issues":["具体问题和理由"]}。')], key);
}

export function parseReview(text) {
  const raw = String(text ?? '').trim();
  if (/^(?:\[(?:同意|可以了|agree)\]|可以了)[。.!！]?$/i.test(raw)) return { ok: true, text: '' };
  for (const obj of planObjects(raw)) {
    if (obj?.ok === true && (obj.issues === undefined || (Array.isArray(obj.issues) && !obj.issues.length))) return { ok: true, text: '' };
    if (obj?.ok === false && Array.isArray(obj.issues) && obj.issues.length && obj.issues.every(s => typeof s === 'string' && s.trim())) {
      return { ok: false, text: obj.issues.map(s => s.trim()).join('\n') };
    }
  }
  return { ok: false, text: raw || tr('审阅成员没有返回意见') };
}

export const disputeSystem = member => tr('tasks.dispute', [member.name]);

export function disputePrompt(run, draftMessage, opinions, previous = [], key = newKey()) {
  return placeKeyRule([objective(run, key), ...(run.notes || []).map(note => said(key, '', note, true)),
    ...previous.map(m => said(key, m.memberId, m.text)), tr('本轮仍有分歧的方案与意见'),
    ...[draftMessage, ...opinions].map(m => said(key, m.memberId, m.text))], key);
}

export function parseDispute(text, draftMessage, opinions) {
  const parties = new Set([draftMessage.memberId, ...opinions.map(o => o.memberId)]);
  const nonempty = s => typeof s === 'string' && s.trim();
  for (const obj of planObjects(text)) {
    if (!Array.isArray(obj?.items) || !obj.items.length) continue;
    const items = [];
    for (const item of obj.items) {
      if (!nonempty(item?.topic) || !Array.isArray(item.sides) || item.sides.length < 2) break;
      const ids = new Set(item.sides.map(s => s?.memberId));
      if (ids.size !== item.sides.length || !item.sides.every(s => parties.has(s?.memberId) && nonempty(s.view) && nonempty(s.why))) break;
      items.push({ id: 'D' + (items.length + 1), topic: item.topic.trim(),
        sides: item.sides.map(s => ({ memberId: s.memberId, view: s.view.trim(), why: s.why.trim() })) });
    }
    if (items.length === obj.items.length && opinions.every(o => items.some(i => i.sides.some(s => s.memberId === o.memberId)))) return items;
  }
  return [{ id: 'D1', topic: tr('方案与互审原文'), sides: [draftMessage, ...opinions].map(m => ({
    memberId: m.memberId, view: m.text || tr('审阅成员没有返回意见'), why: tr('理由见原文'),
  })) }];
}

function disputeDecisions(dispute, key) {
  return dispute.items.map(item => {
    const side = item.sides.find(s => s.memberId === item.choice);
    return said(key, '', item.topic + '\n' + (item.custom ?? [side.view, side.why].join('\n')), true);
  }).join('\n\n');
}

export function planText(tasks, members, mine) {
  return tasks.map((t) => {
    const who = members ? (members.find((m) => m.id === t.assigneeId)?.name || '?') : (t.assignee || '?');
    const st = t.status && t.status !== 'pending' && t.status !== 'ready' ? `［${STATUS_TEXT[t.status] || t.status}］` : '';
    return tr('- {0} {1}（负责：{2}）{3}{4}{5}{6}', [
      t.id, t.title, who,
      t.deps?.length ? tr(' 依赖 {0}', [t.deps.join('、')]) : '',
      st, t.id === mine ? tr('  ← 你') : '',
      members ? '' : '\n  ' + [t.spec, ...(t.acceptance || [])].join('\n  '),
    ]);
  }).join('\n');
}

export const STATUS_TEXT = {
  get pending() { return tr('等待前置任务'); },
  get ready() { return tr('排队中'); },
  get running() { return tr('进行中'); },
  get verifying() { return tr('验证中'); },
  get review() { return tr('待审查'); },
  get approved() { return tr('已通过'); },
  get failed() { return tr('失败'); },
  get blocked() { return tr('等你回答'); },
  get skipped() { return tr('已跳过'); },
  get cancelled() { return tr('已取消'); },
};

export function workerSystem(space, run, task, me, { api = false, cwd } = {}) {
  const directory = run.mode === 'git'
    ? tr('{0}这是专门给你这个子任务建的独立副本（git worktree），别人看不到你的改动；用户审查通过后才会合并。\n- 不要执行 git commit / push / checkout / 切换分支，软件会替你提交。', [api ? '' : `${cwd}\n`])
    : tr('{0}这是大家共用的文件夹，你的改动会直接生效（用户可以撤销）。', [api ? '' : `${cwd}\n`]);
  return tr('tasks.worker', [
    me.name, task.id, directory,
    canRun(space.access) ? tr('- 你可以在工作目录里运行命令（例如跑测试）来验证结果。') : tr('- 不要运行命令，只读写文件。'),
    me.persona ? tr('\n## 你的额外设定\n{0}\n', [me.persona]) : '',
    api ? `\n${fileBlockRules()}\n` : '',
  ]);
}

function decisionsText(run, key) {
  const parts = (run.notes || []).map(note => said(key, '', note, true));
  if (run.dispute?.resolvedAt != null) parts.push(disputeDecisions(run.dispute, key));
  const answers = (run.clarify?.questions || []).filter((q) => Object.hasOwn(run.clarify.answers, q.id));
  if (answers.length) parts.push(tr('## 用户的回答\n{0}', [answers.map((q) => `- ${escapeTags(q.text)}\n  ${said(key, '', run.clarify.answers[q.id], true)}`).join('\n')]));
  if (run.assumptions?.length) parts.push(tr('## 假设\n{0}', [run.assumptions.map((a) => `- ${escapeTags(a)}`).join('\n')]));
  return parts.length ? tr('# 已经定下的\n{0}', [parts.join('\n\n')]) : '';
}

export function workerPrompt(space, run, task, { files = null, conflict = null, key = newKey(), memory = '', maxDepReport = 1500, fileText } = {}) {
  const fixed = [memory, tr('# 整体计划\n{0}', [planText(run.tasks, space.members, task.id)])];
  fixed.push(tr('# 你的子任务 {0}：{1}\n{2}', [task.id, task.title, task.spec]));
  fixed.push(criteriaText(taskCriteria(run, task)));
  const deps = run.tasks.filter((t) => task.deps.includes(t.id));
  if (deps.length) {
    const mergedAny = run.mode === 'git' && deps.some((d) => d.status === 'approved');
    fixed.push(tr('# 前置任务的结果\n{0}{1}', [deps.map((d) => {
      const who = space.members.find((m) => m.id === d.assigneeId)?.name || '?';
      if (d.status === 'skipped') {
        return `## ${d.id} ${d.title}（${who}，${STATUS_TEXT.skipped}）\n${tr('（该前置任务已跳过，未产生改动）')}`;
      }
      const attempts = d.attempts || [];
      let i = attempts.findLastIndex((a) => !a.error && !['failed', 'question', 'cancelled', 'stopped'].includes(a.outcome));
      if (i < 0) i = attempts.length - 1;
      let rep = attempts[i]?.report || tr('（没有报告）');
      if (rep.length > maxDepReport) rep = rep.slice(0, Math.min(maxDepReport, 400)) + tr('……（完整记录见任务 {0} 第 {1} 次执行）', [d.id, i + 1]);
      if (i > 0) rep += '\n' + tr('（最新验收通过的第 {0} 版；更早的 {1} 个版本已被取代，如需回查原因见记忆库或任务记录）', [i + 1, i]);
      return `## ${d.id} ${d.title}（${who}）\n${rep}${d.changes?.length ? tr('\n改动的文件：{0}', [d.changes.map((c) => c.path).join('、')]) : ''}`;
    }).join('\n\n'), mergedAny ? tr('\n（这些结果已经合并进你的副本。）') : '']));
  }
  if (fileText || files) fixed.push(fileText || filesForPrompt(files));
  const parts = [...fixed.map(escapeTags), objective(run, key), decisionsText(run, key)];
  const prev = task.attempts.filter((a) => a.report || a.error);
  if (prev.length) parts.push(tr('# 你上一次的结果\n{0}\n（你上次的改动还在工作目录里，在此基础上继续。）', [escapeTags(prev.at(-1).report || prev.at(-1).error)]));
  if (task.notes?.length) parts.push(tr('# 用户中途补充的要求（协调者转给你的，请一并照做）\n{0}', [task.notes.map((n) => said(key, '', n.text, true)).join('\n')]));
  if (task.feedbacks?.length) parts.push(tr('# 用户的意见（请按意见修改）\n{0}', [task.feedbacks.map((f) => said(key, '', f.text, true)).join('\n')]));
  const last = task.verify?.at(-1);
  if (last && !last.passed) {
    const failures = [...last.checks.filter(c => c.code !== 0).map(c => JSON.stringify(c)),
      ...last.verdicts.filter(v => v.result === 'fail').map(v => v.item + ' — ' + v.why)];
    if (failures.length) parts.push(tr('上次验证没过\n{0}', [escapeTags(failures.join('\n\n'))]));
  }
  if (task.question && task.answer) parts.push(tr('# 你之前的问题\n{0}\n# 用户的回答\n{1}', [escapeTags(task.question), said(key, '', task.answer, true)]));
  if (conflict) parts.push(tr('# 合并冲突\n你的改动和已经通过的其他子任务冲突了。下面这些文件里有 <<<<<<< ======= >>>>>>> 冲突标记，请解决冲突（保留双方都需要的内容），删除所有冲突标记：\n{0}', [conflict.map((f) => `- ${escapeTags(f)}`).join('\n')]));
  parts.push(tr('现在开始做。做完按规则报告。'));
  return placeKeyRule(parts, key);
}

/** 顺手发现独立于任务报告，不进入依赖任务的执行说明。 */
export function parseReport(text) {
  const lines = String(text || '').trim().split(/\r?\n/);
  const heading = /^(?:#{1,6}\s*)?(?:顺手发现|Incidental findings)\s*(?:[:：]\s*(.*))?$/i;
  const header = lines.findIndex(line => heading.test(line.replace(/\*\*/g, '').trim()));
  const findings = [];
  if (header >= 0) {
    const inline = heading.exec(lines[header].replace(/\*\*/g, '').trim())[1];
    if (inline && !/^(?:无|没有|none|n\/a)[.。]?$/i.test(inline)) findings.push(inline);
    let end = header + 1;
    for (; end < lines.length; end++) {
      const bullet = /^\s*(?:[-*•]\s+|\d+[.)、]\s*)(.+?)\s*$/.exec(lines[end]);
      if (bullet) findings.push(bullet[1]);
      else if (lines[end].trim()) break;
    }
    lines.splice(header, end - header);
  }
  const extra = findings.length ? { findings } : {};
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
    const m = lines[i].replace(/[*`]/g, '').trim().match(RESULT_RE);
    if (m) {
      const report = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n').trim();
      const outcome = /^(完成|Done)$/i.test(m[1]) ? 'done' : /^(失败|Failed)$/i.test(m[1]) ? 'failed' : 'question';
      return { outcome, detail: m[2].trim(), report, ...extra };
    }
  }
  return { outcome: 'done', detail: '', report: lines.join('\n').trim(), noResultLine: true, ...extra };
}

export function summarySystem(space, me) {
  return tr('tasks.summary', [me.name]);
}

export function summaryPrompt(space, run, { key = newKey(), memory = '' } = {}) {
  const tasks = run.tasks.map((t) => {
    const who = space.members.find((m) => m.id === t.assigneeId)?.name || '?';
    const a = t.attempts.at(-1);
    return tr('## {0} {1}（{2}，{3}，做了 {4} 次）\n{5}{6}{7}', [
      t.id, escapeTags(t.title), escapeTags(who), STATUS_TEXT[t.status], t.attempts.length,
      escapeTags(a?.report || a?.error || tr('（没有报告）')),
      t.changes?.length ? tr('\n改动：{0}', [t.changes.map((c) => escapeTags(c.path)).join(tr('、'))]) : '',
      t.feedbacks?.length ? tr('\n用户意见：\n{0}', [t.feedbacks.map((f) => said(key, '', f.text, true)).join('\n')]) : '',
    ]);
  }).join('\n\n');
  return placeKeyRule([escapeTags(memory), objective(run, key), ...(run.notes || []).map(note => said(key, '', note, true)),
    tr('# 子任务\n{0}', [tasks]), tr('请写总结。')], key);
}

export function commitSystem(space, me) {
  return tr('tasks.commit', [me.name]);
}

export function commitPrompt(run, { commits, files, summary, key = newKey() }) {
  return tr('tasks.commitPrompt', [
    keyRule(key), objective(run, key), escapeTags(summary),
    escapeTags(files.map((f) => f.path).join('\n')), escapeTags(commits.join('\n\n---\n\n')),
  ]);
}

/** 优先看最后一个代码块，再试整段回复里的 JSON。 */
function* planObjects(text) {
  const s = String(text || '');
  const blocks = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)].map((m) => m[1]);
  const candidates = blocks.length ? blocks.reverse() : [];
  candidates.push(s.trim());
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) candidates.push(s.slice(a, b + 1));
  for (const c of candidates) {
    try {
      yield JSON.parse(c);
    } catch { /* 下一个 */ }
  }
}

// 每个清单项都是独立的一行。拒收含换行的命令，确保卡片展示的就是 shell 收到的原文。
export function planLines(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(v => typeof v === 'string').map(v => v.trim()).filter(v => v && !/[\r\n\0]/.test(v)))];
}

export const taskCriteria = (run, task) => planLines([...(run.acceptance || []), ...(task.acceptance || [])]);
const criteriaText = items => items.length ? tr('验收标准\n{0}', [escapeTags(items.map(s => '- ' + s).join('\n'))]) : '';

export const verifierSystem = member => tr('tasks.verifier', [member.name]);
export function verifierPrompt(run, task, checks, changes) {
  return [
    tr('# 你的子任务 {0}：{1}\n{2}', [task.id, task.title, task.spec]),
    ...(run.notes || []), ...(task.notes || []).map(n => n.text),
    tr('验收标准\n{0}', [JSON.stringify(taskCriteria(run, task))]),
    tr('改动的文件：{0}', [(task.changes || []).map(c => c.path).join('\n')]),
    changes, tr('检查结果\n{0}', [JSON.stringify(checks.map(({ cmd, code, out }) => ({ cmd, code, out })))]),
  ].filter(Boolean).map(escapeTags).join('\n\n');
}

export function parseVerdicts(text, expected) {
  const unsure = item => ({ item, result: 'unsure', why: tr('未得到可识别的验证结论') });
  for (const obj of planObjects(text)) {
    const rows = Array.isArray(obj) ? obj : obj?.verdicts;
    if (!Array.isArray(rows)) continue;
    const byItem = new Map();
    for (const row of rows) {
      const item = typeof row?.item === 'string' && row.item.trim();
      if (!item) continue;
      const result = ({ '过': 'pass', '没过': 'fail', '没法判断': 'unsure' })[row.result] || row.result;
      const why = typeof row.why === 'string' ? row.why.trim() : '';
      byItem.set(item, !byItem.has(item) && ['pass', 'fail', 'unsure'].includes(result)
        ? { item, result, why: why || (result === 'fail' ? tr('验证者未说明原因') : '') } : unsure(item));
    }
    if (expected) return expected.map(item => byItem.get(item) || unsure(item));
    if (byItem.size) return [...byItem.values()];
  }
  return (expected || ['']).map(unsure);
}

export function parsePlan(text) {
  for (const j of planObjects(text)) {
    const tasks = Array.isArray(j) ? j : j?.tasks;
    if (!Array.isArray(tasks) || !tasks.length) continue;
    const assumptions = Array.isArray(j.assumptions)
      ? j.assumptions.filter((a) => typeof a === 'string' && a.trim()).slice(0, 10).map((a) => a.trim().slice(0, 300)) : [];
    return { tasks, assumptions, acceptance: planLines(j.acceptance), checks: planLines(j.checks) };
  }
  return null;
}

export function extractPlan(text) {
  return parsePlan(text)?.tasks || null;
}

export function parseClarify(text) {
  for (const j of planObjects(text)) {
    if (!Array.isArray(j?.questions) || !j.questions.length) continue;
    if (Array.isArray(j.tasks) && j.tasks.length) return null;
    const questions = [];
    const ids = new Set();
    for (const q of j.questions) {
      if (typeof q?.text !== 'string' || !q.text.trim()) continue;
      let id = String(q.id ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 12);
      let n = questions.length + 1;
      while (!id || ids.has(id)) id = `Q${n++}`;
      ids.add(id);
      questions.push({ id, text: q.text.trim().slice(0, 300), default: typeof q.default === 'string' ? q.default.trim().slice(0, 200) : '' });
      if (questions.length === 3) break;
    }
    if (questions.length) return { questions };
  }
  return null;
}

/** 规范化计划：id 唯一、负责人映射到成员、依赖有效且无环。 */
export function normalizePlan(rawTasks, members, fallbackId, { max = 12, execute = null } = {}) {
  const byName = new Map(members.map((m) => [m.name, m.id]));
  const ids = new Set();
  const tasks = rawTasks.slice(0, max).map((t, i) => {
    let id = String(t.id || `T${i + 1}`).replace(/[^A-Za-z0-9-]/g, '').slice(0, 12) || `T${i + 1}`;
    while (ids.has(id)) id = `${id}x`;
    ids.add(id);
    const who = String(t.assignee || t.assigneeName || '').replace(/^@/, '').trim();
    const assigneeId = t.assigneeId && members.some((m) => m.id === t.assigneeId) ? t.assigneeId
      : byName.get(who) || members.find((m) => who && (m.engineLabel === who || who.includes(m.name)))?.id || execute?.[0] || fallbackId;
    return {
      id,
      title: String(t.title || tr('子任务 {0}', [i + 1])).trim().slice(0, 80),
      spec: String(t.spec || t.description || t.title || '').trim().slice(0, 6000),
      assigneeId: execute?.length && !execute.includes(assigneeId) ? execute[0] : assigneeId,
      acceptance: planLines(t.acceptance),
      deps: Array.isArray(t.deps) ? t.deps.map(String) : [],
    };
  });
  const known = new Set(tasks.map((t) => t.id));
  for (const t of tasks) t.deps = [...new Set(t.deps.filter((d) => known.has(d) && d !== t.id))];
  // 去环：按顺序检查，形成环的依赖直接去掉
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const reaches = (from, target, seen = new Set()) => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (byId.get(from)?.deps || []).some((d) => reaches(d, target, seen));
  };
  for (const t of tasks) t.deps = t.deps.filter((d) => !reaches(d, t.id));
  return tasks;
}

// ---------- 任务空间：你中途发来的消息先交给协调者 ----------
// 协调者看当前计划、各子任务状态和进展，判断是补充说明、要改计划、只是问问，还是和总目标无关。

/** 各子任务现在做到哪了（给协调者判断用）。 */
function progressText(space, run) {
  return run.tasks.map((t) => {
    const who = space.members.find((m) => m.id === t.assigneeId)?.name || '?';
    const a = t.attempts.at(-1);
    const lines = [tr('## {0} {1}（负责：{2}，{3}{4}）', [t.id, t.title, who, STATUS_TEXT[t.status] || t.status, t.deps?.length ? tr('，依赖 {0}', [t.deps.join('、')]) : ''])];
    lines.push(t.spec, criteriaText(t.acceptance || []));
    if (t.notes?.length) lines.push(tr('已有的补充说明：\n{0}', [t.notes.map((n) => `- ${n.text}`).join('\n')]));
    if (t.status === 'running' && a) {
      const acts = (a.activities || []).slice(-8).map((x) => `- ${x.label}`).join('\n');
      lines.push(tr('正在做，已经做了：\n{0}', [acts || tr('（还没有动作）')]));
    } else if (a?.report || a?.error) {
      lines.push(tr('最近一次的结果：{0}', [(a.report || a.error).slice(0, 1200)]));
    }
    if (t.changes?.length) lines.push(tr('改动的文件：{0}', [t.changes.map((c) => escapeTags(c.path)).join(tr('、'))]));
    return lines.join('\n');
  }).join('\n\n');
}

export function triageSystem(space, run, me) {
  return tr('tasks.triage', [me.name, roster(space), modeLine(run), accessLine(space)]) + executorRule(space, run);
}

/** history：这个任务空间里你和协调者最近的几轮对话（不含这一条）。 */
export function triagePrompt(space, run, text, { history = [], key = newKey(), memory = '' } = {}) {
  const parts = [escapeTags(memory)];
  parts.push(tr('# 现在的阶段\n{0}', [run.status === 'done' ? tr('所有子任务都结束了，你已经写过总结；用户还没有结束这个任务。') : run.status === 'plan_review' ? tr('计划还在等用户确认，还没开始执行。') : tr('正在执行。')]));
  parts.push(tr('# 计划和进展\n{0}', [escapeTags(progressText(space, run) || tr('（还没有子任务）'))]));
  parts.push(criteriaText(run.acceptance || []));
  parts.push(objective(run, key), decisionsText(run, key));
  if (history.length) parts.push(tr('# 之前的对话\n{0}', [history.map((m) => said(key, m.name, attachmentText(m, space.workspacePath), m.kind === 'user')).join('\n\n')]));
  parts.push(tr('# 用户刚发来的消息\n{0}', [said(key, '', text, true)]));
  parts.push(tr('请判断并按格式回复。'));
  return placeKeyRule(parts, key);
}

/** 取出协调者的判断：```json 块里的 { type, notes, stop, tasks }，其余文字是给用户的回复。 */
export function parseTriage(text, original = '') {
  const s = String(text || '');
  const blocks = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)];
  let j = null;
  for (const m of [...blocks].reverse()) {
    try { j = JSON.parse(m[1]); break; } catch { /* 下一个 */ }
  }
  if (!blocks.length) { try { j = JSON.parse(s); } catch { /* 普通问答 */ } }
  const reply = !blocks.length && j ? '' : s.replace(/```(?:json)?\s*[\s\S]*?\s*```/gi, '').trim();
  if (!j || typeof j !== 'object') return { type: 'answer', reply: reply || s.trim(), notes: [], stop: [], tasks: null };
  if (j.type === 'discuss') return discussionDecision(j, reply, original);
  if (j.type === 'idea' || (j.type === 'change' && j.uncertain === true)) return ideaDecision(j, reply, original);
  const type = ['note', 'change', 'unrelated', 'answer'].includes(j.type) ? j.type : 'answer';
  const notes = (Array.isArray(j.notes) ? j.notes : []).map((n) => ({ task: String(n.task || n.id || ''), text: String(n.text || '').trim().slice(0, 2000) })).filter((n) => n.task && n.text);
  const stop = (Array.isArray(j.stop) ? j.stop : []).map((x) => (typeof x === 'string' ? { task: x, keep: true } : { task: String(x.task || x.id || ''), keep: x.keep !== false })).filter((x) => x.task);
  const tasks = type === 'change' && Array.isArray(j.tasks) && j.tasks.length ? j.tasks : null;
  return { type: type === 'change' && !tasks ? 'answer' : type, reply: reply || String(j.reply || '').trim(), notes, stop, tasks,
    ...(tasks && Array.isArray(j.acceptance) && { acceptance: planLines(j.acceptance) }),
    ...(tasks && Array.isArray(j.checks) && { checks: planLines(j.checks) }), why: String(j.why || '').trim().slice(0, 600) };
}

function discussionDecision(obj, reply, original) {
  const title = (typeof obj.title === 'string' && obj.title.trim() || original).split('\n')[0].slice(0, 100) || tr('讨论串');
  return { type: 'discuss', title, reply: reply || (typeof obj.reply === 'string' && obj.reply.trim()) || tr('我们在「{0}」里聊。', [title]) };
}

function ideaDecision(j, reply, original) {
  const question = tr('要现在就加进这一轮吗？');
  reply ||= typeof j.reply === 'string' ? j.reply.trim() : '';
  if (j.uncertain === true && !reply.includes(question)) reply = [reply, question].filter(Boolean).join('\n');
  const text = typeof j.text === 'string' && j.text.trim();
  return { type: 'idea', text: text || original, reply, why: typeof j.why === 'string' ? j.why.trim() : '' };
}

/** 空闲时可以回答、记点子或建议目标。是否开轮由用户单独确认。 */
export const idleSystem = (me) => tr('tasks.idle', [me.name]);

export function idlePrompt(space, round, text, history, key = newKey()) {
  return placeKeyRule([
    objective(round, key), escapeTags(round.summary?.text || ''),
    ...history.map(m => said(key, m.name, attachmentText(m, space.workspacePath), m.kind === 'user')),
    tr('# 用户刚发来的消息\n{0}', [said(key, '', text, true)]),
  ], key);
}

export function parseIdleDecision(text, original = '') {
  const s = String(text || '').trim();
  const last = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)].at(-1);
  const block = last && last.index + last[0].length === s.length ? last : null;
  try {
    const obj = JSON.parse(block ? block[1] : s);
    const reply = (block ? s.slice(0, block.index).trim() : '') || (typeof obj?.reply === 'string' ? obj.reply.trim() : '');
    const goal = typeof obj?.objective === 'string' && obj.objective.trim().slice(0, 8000);
    if (obj?.type === 'idea') return ideaDecision(obj, reply, original);
    if (obj?.type === 'discuss') return discussionDecision(obj, reply, original);
    if (obj?.type === 'propose' && goal) return { type: 'propose', objective: goal, reply };
    return { type: 'answer', reply: reply || s };
  } catch {
    return { type: 'answer', reply: s };
  }
}

export function backlogGoalPrompt(items, key = newKey()) {
  return placeKeyRule(items.map(i => said(key, i.ref?.memberName || '', i.text, i.source === 'user')), key);
}

export const improvementSystem = member => tr('tasks.improvements', [member.name]);

export function parseImprovements(text, max) {
  for (const obj of planObjects(text)) {
    if (Array.isArray(obj?.ideas)) return planLines(obj.ideas).slice(0, max);
  }
  throw new Error(tr('未能读取定时优化建议'));
}

// ---------- 聊天空间 → 任务空间：让一个成员把选中的讨论提炼成方案 ----------
export function distillSystem(me) {
  return tr('tasks.distill', [me.name]);
}

export function distillPrompt(messages, { key = newKey() } = {}) {
  const lines = messages.map((m) => said(key, m.kind === 'user' ? '' : m.name, m.text, m.kind === 'user'));
  return tr('{0}\n\n# 选出的讨论\n{1}\n\n请提炼成任务目标。', [keyRule(key), lines.join('\n\n')]);
}
