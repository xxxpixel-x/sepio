import { getLanguage, t } from '../i18n.js';

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => Array.isArray(v) ? v : [];
const text = (v) => typeof v === 'string' ? v : '';
const count = (v) => Number.isFinite(v) && v >= 0 ? v : 0;
const ids = (v) => list(v).filter((id) => Number.isSafeInteger(id) && id > 0);
const segments = ['system', 'memory', 'recap', 'imports', 'recent', 'files'];

function normalizeBreakdown(raw) {
  const result = {};
  for (const key of [...segments, 'omitted']) {
    const part = raw?.[key];
    result[key] = { tokens: count(part?.tokens), chars: count(part?.chars) };
    if (key === 'memory') result[key].entryIds = [...new Set(ids(part?.entryIds))];
    if (key === 'recent' || key === 'omitted') result[key].count = count(part?.count);
  }
  return result;
}

export function normalizeContextResponse(raw) {
  const r = raw?.recap;
  const recap = {
    text: text(r?.text), uptoSeq: count(r?.uptoSeq), version: count(r?.version),
    editedByUser: r?.editedByUser === true, updatedAt: Number.isFinite(r?.updatedAt) ? r.updatedAt : null,
  };
  const members = Object.fromEntries(Object.entries(record(raw?.members) ? raw.members : {}).map(([id, m]) => [id, {
    mode: m?.mode === 'session' ? 'session' : 'stateless',
    lastTurnAt: count(m?.lastTurnAt), running: m?.running === true, canHandoff: m?.canHandoff === true,
    breakdown: normalizeBreakdown(m?.breakdown),
    handoffs: list(m?.handoffs).filter(record).map((h) => ({
      at: count(h.at), reason: text(h.reason), summary: text(h.summary),
      ...(count(h.preTokens) ? { preTokens: count(h.preTokens) } : {}),
      ...(count(h.postTokens) ? { postTokens: count(h.postTokens) } : {}),
    })),
    fill: record(m?.fill) && count(m.fill.window) ? { pct: count(m.fill.pct), estimated: m.fill.estimated === true } : null,
    handoffPct: count(m?.handoffPct),
    handoffAt: count(m?.handoffAt),
    capped: m?.capped === true,
    compactAt: count(m?.compactAt),
  }]));
  return { recap, members, autoHandoffPct: normalizeAutoHandoffPct(raw?.autoHandoffPct) };
}

/** 成员自己的比例选项：跟随全局（''）、各档比例、不自动交接（0）。 */
export function memberHandoffChoices(memberPct, globalPct, tr = t) {
  const own = Number.isInteger(memberPct) ? memberPct : null;
  const values = [...new Set([...AUTO_HANDOFF_PRESETS.filter(Boolean), ...(own ? [own] : [])])].sort((a, b) => a - b);
  return [
    { value: '', label: globalPct ? tr('跟随全局（{0}%）', [globalPct]) : tr('跟随全局（不自动交接）'), selected: own === null },
    ...values.map((v) => ({ value: String(v), label: v + '%', selected: own === v })),
    { value: '0', label: tr('不自动交接'), selected: own === 0 },
  ];
}

export function computeBreakdownRows(breakdown, tr = t) {
  const data = normalizeBreakdown(breakdown);
  const labels = {
    system: tr('角色说明与设定'), memory: tr('记忆库'), recap: tr('前情提要'),
    imports: tr('简报与导入摘要'), files: tr('附带文件'),
    recent: data.recent.count ? tr('最近 {0} 条聊天', [data.recent.count]) : tr('最近聊天'),
  };
  const totalTokens = segments.reduce((sum, key) => sum + data[key].tokens, 0);
  const totalChars = segments.reduce((sum, key) => sum + data[key].chars, 0);
  const rows = segments.map((key) => ({
    key, tone: key, label: labels[key], ...data[key],
    pct: totalTokens ? data[key].tokens / totalTokens * 100 : totalChars ? data[key].chars / totalChars * 100 : 0,
  }));
  return { rows, totalTokens, totalChars, hasData: totalTokens > 0 || totalChars > 0, omitted: data.omitted };
}

const compactFormats = new Map();
export function formatCountCompact(n, lang = getLanguage()) {
  if (!compactFormats.has(lang)) compactFormats.set(lang, new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }));
  return compactFormats.get(lang).format(count(n));
}

export function handoffButtonState(memberCtx, { speaking = false, archived = false } = {}, tr = t) {
  let reason = '';
  if (archived) reason = tr('空间已归档');
  else if (speaking || memberCtx?.running) reason = tr('正在发言，说完后才能重开会话');
  else if (!memberCtx || memberCtx.canHandoff === false) reason = tr('当前成员不保持长会话，每轮已自动重新组装上下文');
  return { disabled: !!reason, reason };
}

export function formatHandoffReason(reason, tr = t) {
  switch (reason) {
    case 'auto': return tr('自动交接');
    case 'manual': return tr('手动重开');
    case 'config_changed': return tr('设置变更');
    case 'engine_compacted': return tr('引擎压缩');
    default: return tr('换了新会话');
  }
}

export function fillTooltip(memberCtx, tr = t, lang = getLanguage()) {
  const parts = [];
  if (memberCtx?.fill?.estimated) parts.push(tr('引擎没有报告用量，这是 Sepio 的估算'));
  if (memberCtx?.capped && count(memberCtx.handoffAt) > 0) {
    parts.push(count(memberCtx.compactAt) > 0
      ? tr('引擎约 {0} 时会自己压缩，Sepio 会在约 {1} 时提前交接', [formatCountCompact(memberCtx.compactAt, lang), formatCountCompact(memberCtx.handoffAt, lang)])
      : tr('Sepio 会在约 {0} 时提前交接，避开引擎自动压缩', [formatCountCompact(memberCtx.handoffAt, lang)]));
  }
  return parts.join('\n');
}

export function formatHandoffTitle(handoff, memberName = '', tr = t, lang = getLanguage()) {
  if (handoff?.reason !== 'engine_compacted') return tr('换了新会话');
  const who = text(memberName).trim();
  const pre = count(handoff.preTokens);
  const post = count(handoff.postTokens);
  if (who) {
    if (pre && post) return tr('{0} 自动压缩了上下文（{1} → {2}）', [who, formatCountCompact(pre, lang), formatCountCompact(post, lang)]);
    if (pre) return tr('{0} 自动压缩了上下文（压缩前约 {1}）', [who, formatCountCompact(pre, lang)]);
    return tr('{0} 自动压缩了上下文', [who]);
  }
  if (pre && post) return tr('引擎自动压缩了上下文（{0} → {1}）', [formatCountCompact(pre, lang), formatCountCompact(post, lang)]);
  if (pre) return tr('引擎自动压缩了上下文（压缩前约 {0}）', [formatCountCompact(pre, lang)]);
  return tr('引擎自动压缩了上下文');
}

export function statelessContextTip(memberCtx, hasRecap = true, tr = t) {
  const recent = count(memberCtx?.breakdown?.recent?.count);
  const omitted = count(memberCtx?.breakdown?.omitted?.count);
  if (omitted) return hasRecap ? tr('最近 {0} 条在、更早的 {1} 条已压进前情提要', [recent, omitted])
    : tr('最近 {0} 条在、更早的 {1} 条已省略', [recent, omitted]);
  return recent ? tr('最近 {0} 条在上下文中', [recent]) : '';
}

export function formatActionSummary(actions, tr = t) {
  const items = [];
  for (const action of list(actions)) {
    const cmd = text(action).trim();
    if (cmd && cmd !== items.at(-1)) items.push(cmd);
  }
  return items.length ? { items, text: tr('运行了：{0}', [items.join(' · ')]) } : null;
}

export const MEMORY_FILTERS = ['all', 'decision', 'constraint', 'preference', 'rejected', 'open', 'result', 'superseded'];
// Store translation keys so callers can select a language at render time.
export const MEMORY_TYPE_LABELS = {
  decision: '决定', constraint: '约束', fact: '项目事实', preference: '偏好', question: '问题',
  proposal: '提议', disagreement: '分歧', rejected: '否决过', result: '任务结果',
};
export const MEMORY_FILTER_LABELS = { ...MEMORY_TYPE_LABELS, all: '全部', open: '提议与分歧', superseded: '已取代' };
const active = (e) => (e.status ?? 'active') === 'active';
export function matchesMemoryFilter(entry, filter) {
  if (!record(entry)) return false;
  if (filter === 'all') return true;
  if (filter === 'superseded') return ['superseded', 'resolved', 'retracted'].includes(entry.status);
  if (!active(entry)) return false;
  if (filter === 'open') return ['proposal', 'disagreement', 'question'].includes(entry.type);
  return MEMORY_FILTERS.includes(filter) && entry.type === filter;
}

export function filterMemoryEntries(entries, filter = 'all', query = '') {
  const q = text(query).trim().toLowerCase();
  const id = /^#?(\d+)$/.exec(q);
  return list(entries).filter((e) => {
    if (!matchesMemoryFilter(e, filter)) return false;
    if (!q) return true;
    if (id && Number(id[1]) === e.id) return true;
    if (id && q.startsWith('#')) return false;
    return [e.text, e.reason, e.scope, e.task, ...list(e.topics), ...list(e.files), ...list(e.source?.files)]
      .some((value) => text(value).toLowerCase().includes(q));
  }).sort((a, b) => Number(active(b)) - Number(active(a)) || b.id - a.id);
}

export function countMemoryFilters(entries) {
  return Object.fromEntries(MEMORY_FILTERS.map((filter) => [filter, list(entries).filter((e) => matchesMemoryFilter(e, filter)).length]));
}

export function formatMemoryOrigin(entry, tr = t) {
  if (entry?.type === 'rejected' && entry.origin === 'attempt') {
    const tag = entry.attempt?.model || entry.attempt?.engine;
    return { kind: 'attempt', label: tag ? tr('试过走不通·{0}', [tag]) : tr('试过走不通') };
  }
  if ((entry?.origin === 'user' || entry?.confirmedBy === 'user') && ['decision', 'constraint', 'preference'].includes(entry.type)) {
    return { kind: 'user', label: tr('你定的') };
  }
  if (entry?.type === 'rejected' && (entry.origin === 'user' || entry.confirmedBy === 'user')) {
    return { kind: 'user', label: tr('你定的') };
  }
  return entry?.type === 'decision' ? { kind: 'default', label: tr('默认通过的') } : null;
}

export function formatMemorySources(source, tr = t) {
  const chips = ids(source?.messages).map((seq) => ({ kind: 'message', seq, label: tr('消息 {0}', [seq]) }));
  for (const ref of list(source?.tasks)) {
    if (!text(ref).trim()) continue;
    const [taskId, attempt] = ref.split('/');
    chips.push({ kind: 'task', ref, taskId, label: attempt ? tr('任务 {0} 第 {1} 次执行', [taskId, attempt]) : tr('任务 {0}', [taskId]) });
  }
  for (const file of list(source?.files)) if (text(file).trim()) chips.push({ kind: 'file', file, label: file });
  return chips;
}

export const AUTO_HANDOFF_PRESETS = [0, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90];
export function normalizeAutoHandoffPct(value) {
  if (typeof value !== 'number' && !text(value).trim()) return 50;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 50;
  return n === 0 ? 0 : Math.max(1, Math.min(100, Math.round(n)));
}
