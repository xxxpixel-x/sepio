import { resolveTurnAccess } from './access.mjs';
import { assembleContext, escapeTags, memoryForTurn, withOverflowRetry } from './context.mjs';
import { t as tr } from './i18n.mjs';
import { improvementSystem, parseImprovements } from './task-prompts.mjs';
import { runAgentTurn } from './turn-runner.mjs';

// 独立的一次只读调用。即使执行者正在改共享文件，快照也不移动它的改动基线。
export async function findImprovements(host, { member, max, items, objective, signal }) {
  const system = improvementSystem(member);
  const { access } = resolveTurnAccess({ spaceKind: 'task', spaceAccess: host.access, role: 'propose' });
  const api = host.registry.isApi(member.engine);
  const files = api ? host.ws.readOnlySnapshot() : undefined;
  const canReadMemoryDir = host.registry.supportsReadOnlyDirs?.(member.engine);
  const instruction = tr('请提出最多 {0} 条建议。', [max]);
  const lines = items.map(i => ({ text: escapeTags(i.text) }));
  const build = tokenBudget => assembleContext({ system, tokenBudget, files, lines,
    memory: limits => memoryForTurn({ memory: host.memory, memoryDir: host.memoryDir, canReadMemoryDir,
      task: { coordinator: true }, query: objective, api }, limits),
    compose: s => [tr('# 总目标\n{0}', [escapeTags(objective)]), s.memory.prefix, s.memory.extras, s.files,
      s.recent && tr('待议清单已有事项\n{0}', [s.recent]), instruction].filter(Boolean).join('\n\n'),
  });
  const sink = {};
  const { result } = await withOverflowRetry({ contextOptions: host.contextOptions }, member, sink, build,
    ctx => runAgentTurn(host.registry, member, { system, prompt: ctx.prompt, cwd: host.workspacePath, access,
      readOnlyDirs: canReadMemoryDir ? [host.memoryDir] : [], signal, sink }), signal);
  signal.throwIfAborted();
  return parseImprovements(result.text, max);
}
