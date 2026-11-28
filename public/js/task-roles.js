import { $, esc, toast, tr } from './util.js';

const stages = { plan: '出方案', review: '互审', execute: '执行', verify: '验证' };
const auto = () => tr('协调者决定');

// 同一份选择用于新建表单和设置页。多选名单保留点选顺序，第一位是无效指派的接手人。
export function roleEditor(box, members, settings = {}, coordinatorId) {
  const roles = { plan: null, review: settings.discuss === false ? [] : null, execute: null, verify: null, ...settings.roles };
  const label = m => m.name || tr('成员 {0}', [members.indexOf(m) + 1]);
  const name = id => label(members.find(m => m.id === id));
  function draw() {
    const ids = new Set(members.map(m => m.id));
    for (const [stage, value] of Object.entries(roles)) {
      if (value != null && ![value].flat().every(id => ids.has(id))) roles[stage] = null;
    }
    const planner = roles.plan || coordinatorId();
    if (roles.review?.includes(planner)) {
      const next = roles.review.filter(id => id !== planner);
      roles.review = next.length ? next : null;
    }
    box.innerHTML = Object.entries(stages).map(([stage, title]) => {
      const value = roles[stage], caption = tr(title);
      if (stage === 'plan' || stage === 'verify') return `<label class="role-row"><span>${caption}</span>
        <select data-stage="${stage}"><option value="">${auto()}</option>${members.map(m => `<option value="${esc(m.id)}" ${m.id === value ? 'selected' : ''}>${esc(label(m))}</option>`).join('')}</select></label>`;
      const selected = value == null ? auto() : value.length ? value.map(name).join(tr('、')) : tr('不审');
      const choices = [['', auto()], ...(stage === 'review' ? [['!none', tr('不审')]] : []),
        ...members.filter(m => stage !== 'review' || m.id !== planner).map(m => [m.id, label(m)])];
      return `<div class="role-row"><span>${caption}</span><details data-stage="${stage}">
        <summary aria-label="${esc(caption + ' · ' + selected)}">${esc(selected)}</summary>
        ${choices.map(([id, text]) => `<label class="check-row"><input type="checkbox" value="${esc(id)}"
          ${(id === '' ? value == null : id === '!none' ? value?.length === 0 : value?.includes(id)) ? 'checked' : ''}>${esc(text)}</label>`).join('')}
        </details></div>`;
    }).join('');
  }
  box.addEventListener('change', e => {
    const input = e.target, group = input.closest('[data-stage]');
    if (!group) return;
    const stage = group.dataset.stage, id = input.value;
    if (input.type !== 'checkbox') roles[stage] = id || null;
    else if (!id) roles[stage] = null;
    else if (id === '!none') roles.review = [];
    else {
      const selected = roles[stage] || [];
      const next = input.checked ? [...selected, id] : selected.filter(x => x !== id);
      roles[stage] = next.length ? next : null;
    }
    draw();
    const active = $(`[data-stage="${stage}"]`, box);
    if (input.type === 'checkbox') {
      active.open = true;
      $(`input[value="${CSS.escape(id)}"]`, active).focus();
    } else active.focus();
  });
  draw();
  return { draw, roles };
}

export function warnRoleOverlap(roles, members) {
  const execute = roles?.execute ?? members.map(m => m.id);
  if (roles?.verify && execute.length === 1 && execute[0] === roles.verify) {
    toast(tr('唯一的执行者也是验证者。他执行的子任务由协调者检查。协调者自己执行时只跑检查命令。'));
  }
}
