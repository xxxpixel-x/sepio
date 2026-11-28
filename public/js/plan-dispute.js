import { $, $$, esc, tr } from './util.js';

export function disputeHtml(run, editable) {
  const dispute = run.dispute;
  if (!dispute) return '';
  const open = editable && run.status === 'dispute' && dispute.resolvedAt == null;
  const names = new Map(run.planning.messages.map(m => [m.memberId, m.name]));
  const items = dispute.items.map(item => {
    const group = 'dispute-' + run.id + '-' + item.id;
    const radio = value => `<input type="radio" name="${esc(group)}" value="${esc(value)}" data-keep="${esc(group + '-' + value)}">`;
    const sides = item.sides.map(s => {
      const content = `<span><b>${esc(names.get(s.memberId) || s.memberId)}</b> · ${esc(s.view)}
        <small>${esc(s.why)}</small></span>`;
      return open ? `<label class="dispute-side">${radio(s.memberId)}${content}</label>`
        : `<div class="dispute-side">${item.choice === s.memberId ? `<b>${tr('已选')}</b>` : ''}${content}</div>`;
    }).join('');
    return `<fieldset class="dispute-item" data-dispute-item="${esc(item.id)}"><legend>${esc(item.topic)}</legend>${sides}
      ${open ? `<label class="dispute-side">${radio('!custom')}${tr('我来写')}</label>
        <textarea rows="2" maxlength="4000" data-dispute-custom data-keep="${esc(group)}-text" aria-label="${tr('我的决定')}"></textarea>`
        : item.custom ? `<div class="dispute-side"><b>${tr('我的决定')}</b> ${esc(item.custom)}</div>` : ''}
      </fieldset>`;
  }).join('');
  return `<section class="plan-card ${open ? 'clarify' : ''}" data-dispute="${esc(run.id)}"><b>${tr('分歧卡片')}</b>${items}
    ${open ? `<div class="pc-foot"><span class="grow"></span><button class="btn primary" type="button" data-tact="dispute-resolve" disabled>${tr('定稿')}</button></div>` : ''}</section>`;
}

export function disputeChoices(card) {
  const choices = {};
  for (const block of $$('[data-dispute-item]', card)) {
    const selected = $('input:checked', block)?.value;
    const custom = $('[data-dispute-custom]', block)?.value.trim();
    if (!selected || (selected === '!custom' && !custom)) return null;
    choices[block.dataset.disputeItem] = selected === '!custom' ? { custom } : { side: selected };
  }
  return choices;
}

export function updateDisputeButton(card) {
  const button = card && $('[data-tact="dispute-resolve"]', card);
  if (button) button.disabled = !disputeChoices(card);
}
