// 判断卡片只撤回自己改过的计划字段。执行记录、文件和别的消息的补充说明仍属于原子任务。
import { t as tr } from './i18n.mjs';

const definition = ['title', 'spec', 'assigneeId', 'deps', 'acceptance', 'removed'];
const progress = ['status', 'question', 'fixes', 'verifySince'];
const roundFields = ['acceptance', 'proposedChecks', 'pendingChecks', 'hold', 'paused', 'stops', 'status', 'finishedAt'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, structuredClone(obj[k])]));
const conflict = () => new Error(tr('相关计划已经变更或通过审查，无法撤回这次判断'));

export function capturePlan(run) {
  return { ...pick(run, roundFields), tasks: run.tasks.map(t => ({ id: t.id, attempts: t.attempts.length,
    ...pick(t, [...definition, ...progress]) })) };
}

function differences(before, after, keys) {
  return Object.fromEntries(keys.filter(k => !same(before[k], after[k]))
    .map(k => [k, { before: before[k], after: structuredClone(after[k]) }]));
}

export function planUndo(before, run, decision) {
  const affected = new Set([...decision.added, ...decision.removed, ...decision.stopped, ...decision.changed].map(x => x.task));
  const tasks = run.tasks.filter(t => affected.has(t.id)).map(task => {
    const old = before.tasks.find(t => t.id === task.id);
    if (!old) return { id: task.id, added: pick(task, definition) };
    return { id: task.id, fields: differences(old, task, [...definition, ...progress]), attempts: old.attempts };
  });
  const priorOrder = before.tasks.map(t => t.id), appliedOrder = run.tasks.map(t => t.id);
  const order = !same(priorOrder, appliedOrder) && { before: priorOrder, after: appliedOrder };
  return { fields: differences(before, run, roundFields), tasks, ...(order && { order }) };
}

// 老判断卡序列化时会省略 undefined；这些字段在当前轮次加载时已有默认值。
function savedValue(key, value) {
  if (value == null) {
    if (['acceptance', 'proposedChecks', 'pendingChecks', 'stops'].includes(key)) return [];
    if (key === 'fixes') return 0;
  }
  return value;
}

function restoreFields(obj, changes, strict = []) {
  for (const [k, value] of Object.entries(changes)) {
    const before = savedValue(k, value.before);
    if (!same(obj[k], savedValue(k, value.after))) {
      if (strict.includes(k) && !same(obj[k], before)) throw conflict();
      continue;
    }
    if (before === undefined) delete obj[k];
    else obj[k] = structuredClone(before);
  }
}

// 生成撤回后的视图，既给协调者重新判断，也在改判写入前用最新进度再次核对。
export function beforeDecision(run, reply) {
  const undo = reply.decisionUndo;
  const result = { ...run, tasks: run.tasks.map(t => ({ ...t })) };
  if (reply.decision.type === 'note') for (const t of result.tasks) removeDecisionNotes(t, reply);
  if (reply.decision.type !== 'change') return result;
  if (!undo || run.closed) throw conflict();
  restoreFields(result, undo.fields, ['acceptance', 'proposedChecks']);
  if (result.stops.length) result.paused = true;
  for (const change of undo.tasks) {
    const task = result.tasks.find(t => t.id === change.id);
    if (!task || ['approved', 'skipped'].includes(task.status)) throw conflict();
    if (change.added) {
      if (definition.some(k => !same(task[k], savedValue(k, change.added[k])))) throw conflict();
      task.removed = true;
      task.status = 'cancelled';
    } else {
      const active = ['running', 'verifying'].includes(task.status);
      restoreFields(task, change.fields, definition);
      // 已被停下的执行不能把旧进程“恢复”为 running。若按新说明做过，又须按原说明重做。
      if (!task.removed && (task.status === 'running' || active || task.attempts.length > change.attempts)) {
        task.status = 'pending';
        task.question = null;
      }
    }
  }
  const added = new Set(undo.tasks.filter(t => t.added).map(t => t.id));
  if (result.tasks.some(t => !t.removed && t.deps.some(id => added.has(id)))) throw conflict();
  result.tasks = result.tasks.filter(t => !added.has(t.id) || t.attempts.length || t.git);
  if (undo.order) {
    const order = undo.order;
    const common = run.tasks.map(t => t.id).filter(id => order.before.includes(id));
    if (same(common, order.after.filter(id => common.includes(id)))) {
      const sorted = order.before.map(id => result.tasks.find(t => t.id === id)).filter(Boolean);
      let index = 0;
      result.tasks = result.tasks.map(t => order.before.includes(t.id) ? sorted[index++] : t);
    }
  }
  return result;
}

function removeDecisionNotes(task, reply, keepCounters = false) {
  const notes = task.notes;
  const owned = new Set(notes.filter(n => n.decisionId === reply.id));
  // 老卡片没有 decisionId，按任务、原文和卡片时间匹配；有歧义时保留原记录。
  if (!owned.size) for (const entry of reply.decision.notes || []) {
    if (entry.task !== task.id) continue;
    const matches = notes.filter(n => !n.decisionId && n.text === entry.text && n.ts >= reply.ts);
    if (matches.length > 1) throw conflict();
    if (matches.length) owned.add(matches[0]);
  }
  if (!owned.size) return;
  const first = notes.findIndex(n => owned.has(n));
  const prior = notes[first].priorFixes;
  if (!keepCounters && prior && notes.slice(first).every(n => owned.has(n)) &&
      task.attempts.length === prior.attempts && task.verify.length === prior.verifications &&
      task.fixes === 0 && task.verifySince === prior.verifications) {
    task.fixes = prior.fixes;
    task.verifySince = prior.verifySince;
  }
  task.notes = notes.filter(n => !owned.has(n));
}

export async function undoDecision(run, reply, replacement) {
  const d = run.data;
  if (reply.decision.type === 'note') {
    for (const t of d.tasks) removeDecisionNotes(t, reply, replacement?.changed?.some(c => c.task === t.id));
  }
  if (reply.decision.type !== 'change') return;
  if (run.merging.size) await run.integrationQueue;
  let previous = beforeDecision(d, reply);
  const busy = reply.decisionUndo.tasks.map(change => run.task(change.id)).filter(t => ['running', 'verifying'].includes(t.status));
  if (busy.length) {
    await Promise.all(busy.map(t => run.stopForChange(t, true)));
    previous = beforeDecision(d, reply);
  }
  if (run.host.deleting) throw conflict();
  const original = new Map(d.tasks.map(t => [t.id, t]));
  for (const change of reply.decisionUndo.tasks) {
    const task = original.get(change.id);
    const restored = previous.tasks.find(t => t.id === task.id);
    if (!restored) task.status = 'cancelled';
    else {
      for (const k of [...definition, ...progress]) {
        if (restored[k] === undefined) delete task[k];
        else task[k] = restored[k];
      }
    }
  }
  d.tasks = previous.tasks.map(t => original.get(t.id));
  // 撤回过程中其他子任务仍可能结束或暂停，只复原仍对应这次判断的轮次字段。
  restoreFields(d, reply.decisionUndo.fields);
  if (d.stops.length) d.paused = true;
  d.planVersion++;
}
