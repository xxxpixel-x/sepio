import { t as tr } from '../i18n.mjs';
import { brief } from './proc.mjs';

export const readonlyServers = (mcp, readonlyMcp) => Object.fromEntries(Object.entries(mcp).filter(([id]) => readonlyMcp.includes(id)));

// 审批卡会随发言保存。只截短展示的参数，实际执行仍使用原始输入。
export function mcpApproval(server, tool, input) {
  let summary;
  try { summary = brief(JSON.stringify(input), 512); }
  catch { summary = tr('无法显示工具参数'); }
  return { kind: 'mcp', command: `${server} · ${brief(tool, 128)} · ${summary}`, canAlways: false };
}

export function refusal(kind, note) {
  const reason = note ? tr('，理由：{0}', [note]) : '';
  return kind === 'mcp' ? tr('「我」没有同意这次 MCP 工具调用{0}。请按这个决定调整做法。', [reason])
    : tr('「我」没有同意运行这条命令{0}。按这个调整做法，不要换一种写法绕过。', [reason]);
}

export function approvalNote(kind, note) {
  return kind === 'mcp' ? tr('「我」同意了这次 MCP 工具调用，并补充：{0}', [note])
    : tr('「我」同意了刚才那条命令，并补充：{0}', [note]);
}
