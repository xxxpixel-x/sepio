// 一个空间同时只运行最后一轮。历史轮次直接读数据，不再创建会启动计时器的 TaskRun。
import { t as tr } from './i18n.mjs';
import { TaskRun, normalizeRun, preflight, roundSettings, taskFileDiff } from './taskrun.mjs';
import { patchRoles, roundRoles } from './task-roles.mjs';

export function createRounds(host) {
  const runs = host.runs;
  if (runs.length && host.source) runs[0].source ??= host.source;
  const current = host.isTask && runs.at(-1);
  for (const r of runs) {
    if (r !== current) normalizeRun(r);
    r.roles ??= roundRoles(r, host.runHost.members);
    r.autonomy ??= roundSettings(r, host.runHost.members).autonomy;
    if (r.closed && !r.settle) r.settle = r.mode !== 'git' ? 'done' : r.merged ? 'merged'
      : r.git?.intPath && !r.git.removed && r.tasks.some(t => t.status === 'approved') ? 'kept' : 'discarded';
  }
  host.current = current ? new TaskRun(host.runHost, current) : null;
  let transition = null;
  const jobs = new Set();

  function track(work) {
    const job = host.track(work);
    jobs.add(job);
    const done = () => jobs.delete(job);
    job.then(done, done);
    return job;
  }

  function assertReady() {
    if (transition) throw new Error(tr('正在切换轮次或归档状态，请稍等'));
  }

  async function change(kind, fn) {
    assertReady();
    transition = kind;
    try { return await fn(); }
    finally { transition = null; }
  }

  const settings = () => {
    const base = host.nextSettings || host.current?.data || host.initial || {};
    return roundSettings({ ...base, checks: host.runHost.confirmedChecks }, host.runHost.members);
  };

  function find(id) {
    const r = id == null ? host.current?.data : runs.find(r => r.id === id);
    if (!r) throw new Error(tr('找不到这一轮'));
    return r;
  }

  function task(round, id) {
    const t = round.tasks.find(t => t.id === id);
    if (!t) throw new Error(tr('没有这个子任务'));
    return t;
  }

  async function drain() {
    while (jobs.size) await Promise.allSettled([...jobs]);
    clearTimeout(host.current?.timer);
  }

  function start(objective, { proposalId, roundId } = {}) {
    return change('start', async () => {
      host.assertWritable();
      if (host.current && !host.current.data.closed) throw new Error(tr('请先结束当前轮次'));
      if (roundId && roundId !== host.current?.id) throw new Error(tr('当前轮次已改变'));
      // 等空闲问答和改判落盘，再检查卡片仍代表同一个提议。
      await drain();
      let ideaIds, source = !host.current && host.source;
      if (proposalId) {
        const msg = host.runHost.messages.find(m => m.id === proposalId && m.roundId === host.current?.id);
        if (msg?.decision?.type !== 'propose' || msg.decision.withdrawn) throw new Error(tr('找不到这一轮的新目标提议'));
        objective ??= msg.decision.objective;
        ideaIds = msg.decision.ideaIds;
        source = msg.decision.source;
      }
      if (typeof objective !== 'string' || !objective.trim()) throw new Error(tr('请写下这次要完成的目标'));
      if (ideaIds && objective.trim().length > 8000) throw new Error(tr('请先把提议目标精简到 8000 字以内'));
      const pre = await preflight(host.runHost);
      host.assertWritable();
      const run = TaskRun.create(host.runHost, { ...settings(), objective, clarify: source ? false : host.current ? true : host.initial?.clarify }, pre);
      // 沿用上一轮确认过的指纹：上一轮里 AI 改过、你没看过的脚本，这一轮跑检查前仍要你确认
      if (run.data.checks.length && host.current?.data.checkDefinitions) {
        run.data.checkDefinitions = { ...host.current.data.checkDefinitions };
      }
      if (source) run.data.source = source;
      if (pre.mode === 'git') {
        await run.ensureIntegration(pre.head);
        try { host.assertWritable(); } catch (e) { await run.cleanup({ keepIntegration: false }); throw e; }
      }
      if (proposalId) run.data.proposalId = proposalId;
      host.current = run;
      runs.push(run.data);
      host.started(ideaIds);
      host.changed();
      track(run.plan());
      return run.publicView();
    });
  }

  function settle({ settle: choice, message, postBack } = {}) {
    return change('settle-check', async () => {
      host.assertWritable();
      const d = find();
      if (d.closed) throw new Error(tr('这一轮已经结束'));
      if (d.pendingChecks.length) throw new Error(tr('请先处理待确认的检查命令'));
      const result = choice ?? (d.mode !== 'git' ? 'done' : d.merged ? 'merged' : 'kept');
      if (!(d.mode !== 'git' ? ['done'] : d.merged ? ['merged'] : ['merged', 'kept', 'discarded']).includes(result)) {
        throw new Error(tr('这一轮的结束方式无效'));
      }
      if (result === 'merged' && !d.merged) await host.current.assertMergeTarget();
      transition = 'settle'; // 预检通过后，runHost 才向后台报告正在停止。
      host.current.stopForRemoval();
      await drain();
      try {
        if (d.merged && result !== 'merged') throw new Error(tr('这一轮已经合并'));
        if (result === 'merged' && !d.merged) await host.current.mergeIntoProject(message);
        await host.current.finish(result);
      } catch (error) {
        host.current.scheduleClarify();
        host.changed();
        throw error;
      }
      const posted = !!(postBack && d.source && host.postBack(d));
      if (d.source && d.summary?.text && postBack === undefined) d.postBackPending = true;
      host.changed();
      return { ok: true, posted };
    }).then(async result => { await host.idle(); return result; });
  }

  // 此时总结已经写完。不能走手动结算的 drain，因为总结本身就在 jobs 中。
  function autoMerge(run) {
    if (transition || host.current !== run) return;
    return change('auto-merge', async () => {
      host.assertWritable();
      if (!run.data.merged) await run.mergeIntoProject();
      await run.finish('merged');
      run.data.autoMerged = true;
      if (run.data.source && run.data.summary?.text) run.data.postBackPending = true;
      host.changed();
    }).then(() => host.idle());
  }

  function replyToSource(roundId, send) {
    host.assertWritable();
    const round = find(roundId);
    if (!round.closed || !round.postBackPending || typeof send !== 'boolean') throw new Error(tr('请确认是否发回总结'));
    if (send && !host.postBack(round)) throw new Error(tr('来源聊天空间已删除'));
    delete round.postBackPending;
    host.changed();
    return { posted: send };
  }

  function archive() {
    return change('archive', async () => {
      host.assertWritable();
      host.archived = true;
      const r = host.current?.data;
      const interrupted = r?.tasks.filter(t => t.status === 'running') || [];
      host.current?.stopForRemoval();
      await Promise.all([drain(), host.stopBackground()]);
      for (const task of interrupted) {
        if (task.status === 'failed' && task.attempts.at(-1)?.outcome === 'cancelled') task.status = 'ready';
      }
      if (r?.status === 'planning' && !r.stops.some(s => s.type === 'member-unavailable')) r.status = r.tasks.length && !r.planning.request ? 'plan_review' : 'failed';
      if (r?.status === 'executing') r.paused = true;
      host.changed();
      return { ok: true };
    });
  }

  function restore() {
    return change('restore', () => {
      if (!host.archived) return { ok: true };
      host.archived = false;
      host.current?.scheduleClarify();
      host.restored();
      host.changed();
      return { ok: true };
    }).then(async result => { await host.idle(); return result; });
  }

  // 总结已落盘后软件可能在合并或清理副本时退出。等 Space 装好宿主，按原轮次继续收尾。
  const recovering = host.current;
  if (!host.archived && recovering?.data.status === 'done' && !recovering.data.closed && recovering.data.autonomy === 'auto' && recovering.data.mode === 'git') {
    track(Promise.resolve().then(() => recovering.maybeAutoMerge()));
  }

  return {
    get current() { return host.current; },
    get stopping() { return transition === 'settle' || transition === 'archive'; },
    get settings() { return settings(); },
    list: () => runs.map(r => r === host.current?.data ? host.current.publicView() : TaskRun.view(r)),
    detail: (roundId, taskId) => task(find(roundId), taskId),
    fileDiff(roundId, taskId, file) {
      const r = find(roundId);
      return taskFileDiff(host.runHost, r, task(r, taskId), file);
    },
    updateSettings(patch) {
      if (host.current?.data.closed) {
        const base = settings();
        host.nextSettings = roundSettings({ ...base, ...patch, roles: patchRoles(base, patch, host.runHost.members) }, host.runHost.members);
        host.runHost.confirmedChecks = host.nextSettings.checks;
      }
      else host.current?.updateSettings(patch);
    },
    assertReady, track, start, settle, autoMerge, replyToSource, archive, restore,
  };
}
