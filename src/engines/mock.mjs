// 演示引擎：不调用任何 AI，按固定节奏吐出模拟发言，用于检查界面（npm run mock）。
// 会真的往工作目录写文件，用来演示“改动记录 / 撤销 / 任务协作的副本与合并”。
import { t as tr } from '../i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { handoffSystem } from '../context.mjs';
import { editActivity, AbortedError } from './proc.mjs';

export const meta = {
  images: true,
  id: 'mock',
  get label() { return tr('演示 AI'); },
  get vendor() { return tr('演示'); },
  get defaultName() { return tr('演示'); },
  color: '#64748b',
  get models() { return [['', tr('默认')]]; },
  efforts: [''],
  get capabilities() { return tr('模拟发言与改文件'); },
  approvals: true,
  usage: { tokens: true, context: true, quota: true }, // 编造的用量，见 fakeUsage
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new AbortedError());
  const abort = () => { clearTimeout(timer); reject(new AbortedError()); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
  signal?.addEventListener('abort', abort, { once: true });
});

export async function detect() {
  return { available: true, ready: true, note: tr('演示模式，不调用任何 AI') };
}

const uncertainIdea = text => /拿不准|不确定|要不|也许|顺便加|考虑(?:加|改)|maybe|not sure|perhaps/i.test(text);
const isIdea = text => /点子|以后|待议|idea|for later/i.test(text) || uncertainIdea(text);
const isDiscussion = text => /聊聊|聊一聊|讨论|探讨|能不能加|discuss|talk (?:about|through)|could we add/i.test(text);
const discussion = text => ({ type: 'discuss', title: text.split('\n')[0].slice(0, 60) });

/** 演示判断也遵循用户在判断卡片或清单上指定的处理方式。 */
function mockTriage(prompt, names, requested) {
  const said = prompt.split(tr('# 用户刚发来的消息')).pop() || '';
  const text = (said.match(/>\n([\s\S]*?)\n<\//) || [, said])[1].trim();
  const tasks = [...prompt.matchAll(/^## ([A-Za-z0-9-]+) (.+?)(?:（负责：| \(assigned to )(.+?)(?:，|, )(.+?)(?:，|, |）|\))/gm)]
    .map((m) => ({ id: m[1], title: m[2], assignee: m[3], status: m[4] }));
  const open = tasks.filter((t) => !/已通过|已跳过|已取消|Approved|Skipped|Cancelled/.test(t.status));
  const block = (j) => `

\`\`\`json
${JSON.stringify(j)}
\`\`\``;
  if (requested === 'discuss' || (!requested && isDiscussion(text))) return block(discussion(text));
  if (requested === 'idea' || (!requested && isIdea(text))) {
    const uncertain = !requested && uncertainIdea(text);
    return (uncertain ? tr('要现在就加进这一轮吗？') : '') + block({ type: 'idea', text, uncertain });
  }
  if (!requested && /无关|unrelated/i.test(text)) return tr('这和这次任务的目标关系不大，写不进同一份总结。建议新开一个任务空间来做。') + block({ type: 'unrelated', why: tr('和总目标无关') });
  if (requested === 'change' || (!requested && /改|change/i.test(text))) {
    const n = tasks.length + 1;
    const plan = tasks.filter((t) => !/已取消|Cancelled/.test(t.status)).map((t) => ({ id: t.id, title: t.title, assignee: t.assignee, deps: [], spec: tr('（演示）沿用原来的说明') }));
    plan.push({ id: `T${n}`, title: tr('按新要求调整'), assignee: names[0], deps: [], spec: tr('按用户的新要求调整：{0}。写入文件 调整.md', [text.slice(0, 80)]) });
    const running = open.filter((t) => /进行中|In progress/.test(t.status)).map((t) => ({ task: t.id, keep: true }));
    return tr('这条和现在的计划有冲突，我改了计划：加了一个子任务来处理新要求{0}。', [running.length ? tr('，正在做的先停下，改动留着') : '']) + block({ type: 'change', why: tr('新要求改变了做法'), stop: running, tasks: plan });
  }
  if (requested === 'answer' || (!requested && /[?？]/.test(text)) || !open.length) return tr('（演示）目前 {0} 个子任务里还有 {1} 个没做完，进展正常。', [tasks.length, open.length]) + block({ type: 'answer' });
  return tr('不冲突，我把它记成补充说明，交给 {0}。', [open[0].id]) + block({ type: 'note', why: tr('补充要求，不影响现有分工'), notes: [{ task: open[0].id, text }] });
}

async function stream(text, onDelta, signal) {
  for (let i = 0; i < text.length; i += 6) {
    await sleep(15, signal);
    onDelta?.(text.slice(i, i + 6));
  }
  return { text };
}

/** 编造的演示用量：每 4 个字符算一个 token，缓存、窗口和账号额度取固定值。 */
function fakeUsage({ system, prompt }, text) {
  const input = Math.ceil((system.length + prompt.length) / 4);
  const output = Math.ceil(text.length / 4);
  return {
    input, output, cacheRead: 0, cacheWrite: 0,
    contextUsed: input + output, contextWindow: 200000,
    quota: { usedPct: 12, resetsAt: Date.UTC(2030, 0, 1) },
  };
}

export async function runTurn(opts) {
  if (opts.prompt.includes('[TEST_CONTEXT_OVERFLOW]') || (opts.mockContextLimit && opts.prompt.length > opts.mockContextLimit)) {
    throw Object.assign(new Error('context_length_exceeded: maximum context length exceeded'), { contextOverflow: true });
  }
  const r = await reply(opts);
  return { ...r, trackedWrites: true, ...(opts.keepSession || opts.sessionId ? { sessionId: opts.sessionId || 'mock-session-' + randomUUID() } : {}), usage: fakeUsage(opts, r.text) };
}

async function reply({ system, prompt, images = [], cwd, access, signal, onDelta, onActivity, onRaw, onApproval }) {
  const me = (system.match(/(?:你是「|You are “)([^」”]+)[」”]/) || [])[1] || tr('演示');
  const members = [...system.matchAll(/^- @([^（(\s]+)/gm)].map((m) => m[1]);
  onRaw?.(`{"type":"mock.start","me":"${me}"}`);
  if (system === handoffSystem()) {
    const refs = prompt.split('\n').slice(1).filter((s) => /走不通|失败|未完成|待办|failed|didn.t work|unfinished|pending/i.test(s));
    return { text: refs.slice(-3).join('\n') || tr('[无]') };
  }

  if (system.startsWith(tr('你是这个空间记忆库的整理者'))) {
    const { mockOps, mockRecap } = await import('../memory/organize.mjs');
    return { text: JSON.stringify({ ops: mockOps(prompt), recap: mockRecap(prompt) }) };
  }

  await sleep(400, signal);

  // ---- 任务协作：规划 / 审阅 / 子任务 / 总结 ----
  if (system.includes(tr('为这次任务的合并起草提交说明'))) return stream(tr('演示：合并已通过的任务改动'), onDelta, signal);
  if (system.includes(tr('tasks.planFormat'))) {
    const goal = prompt.split(tr('# 总目标\n{0}', [''])).at(-1).split('\n</')[0];
    if (system.includes(tr('## 先问还是直接规划')) && goal.includes(tr('含糊'))) {
      const questions = [
        { id: 'Q1', text: tr('方案写给谁看？'), default: tr('团队成员') },
        { id: 'Q2', text: tr('要不要配图？'), default: tr('不要') },
      ];
      return stream(tr('开始前想确认两件事。\n\n```json\n{0}\n```', [JSON.stringify({ questions })]), onDelta, signal);
    }
    const all = [me, ...members.filter((n) => n !== me)];
    const tasks = [
      { id: 'T1', title: tr('写需求要点'), assignee: all[0], deps: [], spec: tr('在 需求.md 里写下 3 条核心需求。') },
      { id: 'T2', title: tr('写实现思路'), assignee: all[1] || all[0], deps: [], spec: tr('在 实现.md 里写下实现思路。') },
      { id: 'T3', title: tr('汇总成方案'), assignee: all[2] || all[0], deps: ['T1', 'T2'], spec: tr('读 需求.md 和 实现.md，写 方案.md。') },
    ];
    const assumptions = [tr('（演示）沿用共享文件夹里现有的文件结构')];
    const acceptance = [tr('本次子任务修改了至少一个文件')];
    return stream(tr('我把目标拆成三步，前两步可以同时做。\n\n```json\n{0}\n```', [JSON.stringify({ tasks, assumptions, acceptance }, null, 1)]), onDelta, signal);
  }
  if (system.includes(tr('请你审阅计划'))) return stream(tr('[同意]'), onDelta, signal);
  if (system === tr('tasks.verifier', [me])) {
    const line = prompt.split(tr('验收标准\n{0}', [''])).at(-1).split('\n')[0];
    const changed = prompt.includes('{"file":');
    const verdicts = JSON.parse(line).map(item => item === tr('本次子任务修改了至少一个文件')
      ? { item, result: changed ? 'pass' : 'fail', why: changed ? '' : tr('本次没有文件改动') }
      : { item, result: 'unsure', why: '' });
    return stream(JSON.stringify({ verdicts }), onDelta, signal);
  }
  if (system === tr('tasks.backlogGoal', [me])) {
    const items = [...prompt.matchAll(/^<(?:消息 |message )[^>]+>\n([\s\S]*?)\n<\//gm)].map(m => m[1]);
    return { text: JSON.stringify({ type: 'propose', objective: items.join(tr('、')) }) };
  }
  if (system === tr('tasks.improvements', [me])) {
    return { text: JSON.stringify({ ideas: [tr('给项目补一份快速上手示例')] }) };
  }
  if (system === tr('thread.conclude', [me])) {
    const items = [...prompt.matchAll(/^<(?:消息|message) (?:来自="我"|from="Me")>\n([\s\S]*?)\n<\//gmi)].map(m => m[1].replace(/\s+/g, ' ').trim());
    return { text: JSON.stringify({ ideas: items.slice(-2) }) };
  }
  const requested = ['idea', 'discuss', 'note', 'change', 'answer'].find(type =>
    system.endsWith(tr('用户指定按 {0} 重新处理这条原话，必须按该类型回复并给全所需字段。', [type])));
  if (system.startsWith(tr('tasks.idle', [me]))) {
    const latest = prompt.split(tr('# 用户刚发来的消息')).at(-1);
    const goal = (latest.match(/>\n([\s\S]*?)\n<\//) || [,''])[1].trim();
    if (requested === 'discuss' || (!requested && isDiscussion(goal))) return { text: JSON.stringify(discussion(goal)) };
    if (requested === 'idea' || (!requested && isIdea(goal))) return { text: JSON.stringify({ type: 'idea', text: goal }) };
    const answer = requested === 'answer' || !goal || /[?？]/.test(goal);
    const decision = answer ? { type: 'answer' } : { type: 'propose', objective: goal };
    return stream((answer ? tr('（演示）上一轮已结束，可以查看计划和总结。') : '') + '\n```json\n' + JSON.stringify(decision) + '\n```', onDelta, signal);
  }
  // ---- 任务空间：你中途发来的消息，协调者判断怎么处理 ----
  if (system.includes(tr('又发来一条消息'))) return stream(mockTriage(prompt, members.length ? [me, ...members.filter((n) => n !== me)] : [me], requested), onDelta, signal);
  // ---- 聊天空间 → 任务空间：把选出的讨论提炼成目标 ----
  if (system.includes(tr('提炼成任务目标'))) return stream(tr('（演示）把讨论里定下的方案做出来\n\n- 要做：按讨论里的方案改共享文件夹里的文档\n- 已定：先写要点，再汇总\n- 不做：发布和部署\n- 完成标准：方案.md 写好，大家看过没有异议\n\n待定：无'), onDelta, signal);
  // ---- 整理导入的对话 ----
  if (prompt.includes(tr('Markdown 交接文档'))) return stream(tr('## 讨论到哪\n（演示）讨论到了导入功能。\n\n## 已经定下的\n- 演示内容\n\n## 还没解决的\n- 无\n\n## 下一步\n- 继续讨论\n\n## 涉及的文件\n- 无'), onDelta, signal);
  if (prompt.includes(tr('原对话之后又有了下面这些新内容'))) return stream(tr('[无需修改]'), onDelta, signal);
  const topic = prompt.match(/(?:只整理和「|Prepare only the content about “)([^」”]+)[」”]/);
  if (topic) return stream(tr('# {0}\n\n## 背景\n（演示）一个小游戏，{1}交给其他成员来写。\n\n## 已经定下的\n- 演示内容\n\n## 约束和接口\n- 对话写成 JSON：{ "speaker": "", "text": "" }\n\n## 待讨论\n- 结局有几个\n\n相关原文：1, 2', [topic[1], topic[1]]), onDelta, signal);
  if (prompt.includes(tr('把这段对话写成摘要'))) return stream(tr('（演示）较早的部分讨论了导入功能的需求，定下了按篇幅自动选择导入方式。'), onDelta, signal);
  if (system.includes(tr('写一份简洁的总结'))) return stream(tr('### 完成了什么\n三个子任务都已完成（演示）。\n\n### 需要你注意的地方\n这是演示模式的模拟结果。'), onDelta, signal);
  const sub = system.match(/(?:做被分派给你的子任务|working on your assigned task) ([A-Za-z0-9-]+)/);
  if (sub) {
    const id = sub[1];
    // 解决合并冲突：保留双方内容，去掉冲突标记
    if (prompt.includes(tr('# 合并冲突'))) {
      const files = [...prompt.matchAll(/^- (.+)$/gm)].map((m) => m[1]).filter((f) => fs.existsSync(path.join(cwd, f)));
      for (const f of files) {
        const p = path.join(cwd, f);
        fs.writeFileSync(p, fs.readFileSync(p, 'utf8').split('\n').filter((l) => !/^(<<<<<<<|=======|>>>>>>>)/.test(l)).join('\n'));
        onActivity?.(editActivity(f, tr('解决冲突 {0}', [f])));
      }
      return stream(tr('我解决了 {0} 里的冲突，保留了双方的内容。\n结果：完成', [files.join('、')]), onDelta, signal);
    }
    const forced = prompt.match(/(?:写入文件|Write file) (\S+)/i);
    const file = forced ? forced[1] : ({ T1: tr('需求.md'), T2: tr('实现.md'), T3: tr('方案.md') }[id] || `${id}.md`);
    if (prompt.includes(tr('需要确认')) && !prompt.includes(tr('# 用户的回答'))) {
      return stream(tr('我需要先知道周报是给谁看的。\n结果：需要确认：周报的读者是老板还是团队成员？'), onDelta, signal);
    }
    const feedback = prompt.includes(tr('# 用户的意见')) ? tr('（已按意见修改）') : '';
    onActivity?.(editActivity(file, tr('修改 {0}', [file])));
    onRaw?.(`{"type":"mock.write","file":"${file}"}`);
    fs.writeFileSync(path.join(cwd, file), tr('# {0}\n\n- {1} 写的内容{2}\n', [file.replace('.md', ''), me, feedback]));
    await sleep(800, signal);
    return stream(tr('我在 {0} 里写好了内容{1}。没有发现问题。没有剩下的事。\n结果：完成', [file, feedback]), onDelta, signal);
  }

  // ---- 自由群聊 ----
  const speakers = [...prompt.matchAll(/^<(?:消息 来自|message from)="([^"]+)"/gm)].map((m) => m[1]);
  const lastSpeaker = speakers.at(-1) || '';
  const myTurns = speakers.filter((name) => name === me).length;
  const solo = /一对一|one-on-one/i.test(system);
  if (!solo && myTurns >= 2 && !images.length) return { text: tr('[跳过]') };
  let text = lastSpeaker === tr('我') || !lastSpeaker
    ? tr('收到。我是**{0}**，先说说我的看法：这个问题可以拆成两步——先明确目标，再挑最小的可行方案验证。', [me])
    : tr('同意 **{0}** 的思路。我补充一点：把结论记到共享文档里，方便之后回看。', [lastSpeaker]);
  if (access !== 'read' && myTurns === 0) {
    onActivity?.(editActivity(tr('共享文档.md'), tr('修改 共享文档.md')));
    const f = path.join(cwd, tr('共享文档.md'));
    const old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : tr('# 共享文档\n');
    fs.writeFileSync(f, tr('{0}- {1}：先明确目标，再做最小验证。\n', [old.replace(/\n*$/, '\n'), me]));
    text += tr('\n\n（我在 `共享文档.md` 里记了一条。）');
  }
  // 「可运行命令」档：先问能不能跑测试
  if (access === 'run' && onApproval && myTurns === 0) {
    const d = await onApproval({ command: 'npm test && git status' });
    const note = d.note ? `（${d.note}）` : '';
    if (d.allow) {
      onActivity?.({ kind: 'command', label: tr('运行 npm test && git status') });
      text += tr('\n\n测试跑过了，全部通过。') + note;
    } else {
      text += tr('\n\n好，先不跑测试{0}。', [note]);
    }
  }
  if (images.length) text += tr('（看到了 {0} 张图片）', [images.length]);
  if (!solo && myTurns === 1) text += tr(' [结束]');
  return stream(text, onDelta, signal);
}
