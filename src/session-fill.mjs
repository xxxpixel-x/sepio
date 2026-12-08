// 长会话占了多少上下文，以及到没到该交接的比例。
// 用量：引擎报了「已用」就用引擎的；没报就用 Sepio 自己的估算（memberState.est，累计发出和收到的内容，
// 看不到成员内部调用工具返回的内容，所以偏低）。窗口：引擎报了就用，没报就用型号预设或你在连接里填的值。
// 比例：成员自己设了 handoffPct（0 = 不自动交接）就用它，否则跟随全局设置。
import { contextWindowFor } from './context.mjs';

export const validHandoffPct = (n) => Number.isInteger(n) && (n === 0 || (n >= 10 && n <= 95));

/** 成员实际用的比例；0 表示不自动交接。 */
export const effectiveHandoffPct = (member, globalPct) => (validHandoffPct(member.handoffPct) ? member.handoffPct : globalPct);

/** { used, window, pct, estimated }；还没有用量时返回 null。 */
export function sessionFill(member, { usage, estimate, options }) {
  const reported = usage?.contextUsed > 0;
  const used = reported ? usage.contextUsed : estimate > 0 ? estimate : 0;
  if (!used) return null;
  const window = usage?.contextWindow > 0 ? usage.contextWindow : contextWindowFor(member, options);
  return { used, window, pct: Math.min(100, Math.round((used * 100) / window)), estimated: !reported };
}

export function effectiveCompactAt(window, { learnedCompactAt, presetCompactAt } = {}) {
  if (Number.isSafeInteger(learnedCompactAt) && learnedCompactAt > 0 && learnedCompactAt <= window) return learnedCompactAt;
  if (Number.isSafeInteger(presetCompactAt) && presetCompactAt > 0 && presetCompactAt < window) return presetCompactAt;
  return 0;
}

export function handoffAt(window, pct, compactAt = 0) {
  if (!pct || !window) return { tokens: 0, capped: false, compactAt };
  const byPct = Math.ceil((pct * window) / 100);
  const cap = Math.floor(compactAt * 0.9);
  const capped = compactAt > 0 && cap < byPct;
  return { tokens: capped ? cap : byPct, capped, compactAt };
}

export const reachedHandoff = (fill, pct, compactAt = 0) => !!pct && !!fill && fill.used >= handoffAt(fill.window, pct, compactAt).tokens;
