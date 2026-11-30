// 轻量自定义控件：型号自动补全弹层（替代原生 datalist）、日期日历弹层、柔和悬停提示（替代系统 title）
import { ICON, esc, getLanguage, tr } from './util.js';

const hasDom = typeof document !== 'undefined' && !!document.body;

function hostFor(el) {
  return el?.closest?.('dialog[open]') || document.body;
}

function positionPopover(pop, anchor, { gap = 4, minWidth = 0, center = false } = {}) {
  const rect = anchor.getBoundingClientRect();
  pop.style.minWidth = minWidth ? `${minWidth}px` : '';
  const pw = pop.offsetWidth || minWidth || 200;
  const ph = pop.offsetHeight || 160;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const below = vh - rect.bottom - 8;
  const above = rect.top - 8;
  const top = below >= ph || below >= above ? Math.min(rect.bottom + gap, vh - ph - 8) : Math.max(8, rect.top - ph - gap);
  const rawLeft = center ? rect.left + rect.width / 2 - pw / 2 : rect.left;
  const left = Math.max(8, Math.min(rawLeft, vw - pw - 8));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

// ---------------- 1. 型号自动补全（[data-list]） ----------------
let comboEl = null;
let comboInput = null;
let comboItems = [];
let comboIdx = -1;

function closeCombo() {
  if (comboEl) comboEl.remove();
  comboEl = null;
  comboInput = null;
  comboItems = [];
  comboIdx = -1;
}

function readDataList(input) {
  const id = input?.dataset?.list;
  if (!id) return [];
  const root = input.closest?.('dialog') || document;
  const list = root.querySelector?.(`#${CSS.escape(id)}`) || document.getElementById(id);
  if (!list) return [];
  return [...list.querySelectorAll('option')].map((o) => ({
    value: o.value,
    label: (o.textContent || '').trim(),
  })).filter((o) => o.value);
}

function applyCombo(index) {
  const item = comboItems[index];
  if (!item || !comboInput) return;
  const input = comboInput;
  input.value = item.value;
  closeCombo();
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  input.focus();
}

function renderCombo(input, { filter = true } = {}) {
  const all = readDataList(input);
  if (!all.length) { closeCombo(); return; }
  const q = input.value.trim().toLowerCase();
  const exact = all.some((o) => o.value.toLowerCase() === q);
  const items = !filter || !q || exact
    ? all
    : all.filter((o) => o.value.toLowerCase().includes(q) || o.label.toLowerCase().includes(q));
  if (!items.length) { closeCombo(); return; }
  comboInput = input;
  comboItems = items;
  if (comboIdx >= items.length) comboIdx = items.length - 1;
  if (!comboEl) {
    comboEl = document.createElement('div');
    comboEl.className = 'combo-pop';
    comboEl.setAttribute('role', 'listbox');
    comboEl.addEventListener('pointerdown', (e) => {
      const btn = e.target.closest?.('[data-combo-idx]');
      if (!btn) return;
      e.preventDefault();
      applyCombo(Number(btn.dataset.comboIdx));
    });
  }
  const host = hostFor(input);
  if (comboEl.parentNode !== host) host.appendChild(comboEl);
  comboEl.innerHTML = items.map((o, i) => {
    const selected = o.value === input.value;
    const active = i === comboIdx;
    return `<button type="button" class="combo-opt${active ? ' active' : ''}${selected ? ' selected' : ''}" role="option" aria-selected="${selected}" data-combo-idx="${i}">
      <span class="combo-val">${esc(o.value)}</span>${o.label && o.label !== o.value ? `<span class="combo-sub">${esc(o.label)}</span>` : ''}</button>`;
  }).join('');
  positionPopover(comboEl, input, { gap: 4, minWidth: Math.max(input.offsetWidth, 180) });
}

// ---------------- 2. 日历弹窗（定时任务一次性日期选择） ----------------
let calEl = null;
let calTrigger = null;
let calYear = 0;
let calMonth = 0; // 0-11
let calSelected = '';
let calOnPick = null;

export function closeCalendar() {
  if (calEl) calEl.remove();
  calEl = null;
  calTrigger = null;
  calOnPick = null;
}

const pad2 = (n) => String(n).padStart(2, '0');
const fmtDate = (y, m, d) => `${y}-${pad2(m + 1)}-${pad2(d)}`;

function renderCalendar() {
  if (!calEl || !calTrigger) return;
  const now = new Date();
  const todayStr = fmtDate(now.getFullYear(), now.getMonth(), now.getDate());
  const first = new Date(calYear, calMonth, 1);
  const offset = (first.getDay() + 6) % 7; // Monday first
  const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
  const prevDays = new Date(calYear, calMonth, 0).getDate();
  const weekLabels = getLanguage() === 'en' ? ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'] : ['一', '二', '三', '四', '五', '六', '日'];
  const title = getLanguage() === 'en'
    ? first.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
    : `${calYear} 年 ${calMonth + 1} 月`;
  const cells = [];
  for (let i = 0; i < 42; i++) {
    let y = calYear;
    let m = calMonth;
    let d = i - offset + 1;
    let out = false;
    if (d <= 0) { d = prevDays + d; m -= 1; if (m < 0) { m = 11; y -= 1; } out = true; }
    else if (d > daysInMonth) { d -= daysInMonth; m += 1; if (m > 11) { m = 0; y += 1; } out = true; }
    const val = fmtDate(y, m, d);
    const cls = ['cal-day', out ? 'out' : '', val === todayStr ? 'today' : '', val === calSelected ? 'selected' : ''].filter(Boolean).join(' ');
    cells.push(`<button type="button" class="${cls}" data-cal-date="${val}">${d}</button>`);
  }
  calEl.innerHTML = `<div class="cal-head">
      <button type="button" class="icon-btn cal-nav" data-cal-step="-1" aria-label="${esc(tr('上个月'))}">${ICON.back}</button>
      <span class="cal-title">${esc(title)}</span>
      <button type="button" class="icon-btn cal-nav" data-cal-step="1" aria-label="${esc(tr('下个月'))}">${ICON.chevron}</button>
    </div>
    <div class="cal-week">${weekLabels.map((w) => `<span>${w}</span>`).join('')}</div>
    <div class="cal-grid">${cells.join('')}</div>
    <div class="cal-foot"><button type="button" class="btn sm quiet" data-cal-date="${todayStr}">${esc(tr('今天'))}</button></div>`;
  positionPopover(calEl, calTrigger, { gap: 6, minWidth: 248 });
}

export function openCalendar(trigger, value, onPick) {
  if (calTrigger === trigger && calEl) { closeCalendar(); return; }
  closeCalendar();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
  const base = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : new Date();
  calTrigger = trigger;
  calYear = base.getFullYear();
  calMonth = base.getMonth();
  calSelected = fmtDate(calYear, calMonth, base.getDate());
  calOnPick = onPick;
  calEl = document.createElement('div');
  calEl.className = 'cal-pop';
  calEl.setAttribute('role', 'dialog');
  calEl.setAttribute('aria-label', tr('选择日期'));
  calEl.addEventListener('click', (e) => {
    const step = e.target.closest?.('[data-cal-step]');
    if (step) {
      calMonth += Number(step.dataset.calStep);
      if (calMonth < 0) { calMonth = 11; calYear -= 1; }
      else if (calMonth > 11) { calMonth = 0; calYear += 1; }
      renderCalendar();
      return;
    }
    const day = e.target.closest?.('[data-cal-date]');
    if (day) {
      const picked = day.dataset.calDate;
      const cb = calOnPick;
      closeCalendar();
      cb?.(picked);
    }
  });
  hostFor(trigger).appendChild(calEl);
  renderCalendar();
}

// ---------------- 3. 柔和自定义悬停提示（接管原生 title） ----------------
let tipEl = null;
let tipAnchor = null;
let tipTimer = null;
let tipLastHide = 0;

function hideTip() {
  clearTimeout(tipTimer);
  tipTimer = null;
  if (tipEl) tipEl.remove();
  tipEl = null;
  tipAnchor = null;
  tipLastHide = Date.now();
}

function readTipText(el) {
  const raw = el.getAttribute?.('title');
  if (raw) {
    el.dataset.tip = raw;
    el.removeAttribute('title');
  }
  return el.dataset?.tip || '';
}

function showTip(anchor) {
  const text = readTipText(anchor);
  if (!text || !anchor.isConnected) { hideTip(); return; }
  tipAnchor = anchor;
  if (!tipEl) {
    tipEl = document.createElement('div');
    tipEl.className = 'sepio-tip';
    tipEl.setAttribute('role', 'tooltip');
  }
  tipEl.textContent = text;
  const host = hostFor(anchor);
  if (tipEl.parentNode !== host) host.appendChild(tipEl);
  positionPopover(tipEl, anchor, { gap: 6, center: true });
}

if (hasDom) {
  document.addEventListener('focusin', (e) => {
    const input = e.target.closest?.('input[data-list]');
    if (input) { comboIdx = -1; renderCombo(input, { filter: false }); }
  });
  document.addEventListener('click', (e) => {
    const input = e.target.closest?.('input[data-list]');
    if (input && !comboEl) { comboIdx = -1; renderCombo(input, { filter: false }); }
  });
  document.addEventListener('input', (e) => {
    const input = e.target.closest?.('input[data-list]');
    if (input) { comboIdx = 0; renderCombo(input, { filter: true }); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (comboEl) { e.preventDefault(); e.stopPropagation(); closeCombo(); return; }
      if (calEl) { e.preventDefault(); e.stopPropagation(); closeCalendar(); return; }
      hideTip();
    }
    if (!comboEl || e.target !== comboInput || !comboItems.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      comboIdx = comboIdx < 0 ? (step > 0 ? 0 : comboItems.length - 1) : (comboIdx + step + comboItems.length) % comboItems.length;
      renderCombo(comboInput, { filter: false });
    } else if (e.key === 'Enter' && comboIdx >= 0 && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      applyCombo(comboIdx);
    } else if (e.key === 'Tab') {
      closeCombo();
    }
  });
  document.addEventListener('focusout', (e) => {
    if (comboInput && e.target === comboInput) setTimeout(() => { if (document.activeElement !== comboInput) closeCombo(); }, 80);
    if (tipAnchor && e.target === tipAnchor) hideTip();
  });
  document.addEventListener('pointerdown', (e) => {
    hideTip();
    if (comboEl && !e.target.closest?.('.combo-pop') && e.target !== comboInput) closeCombo();
    if (calEl && !e.target.closest?.('.cal-pop') && !calTrigger?.contains?.(e.target)) closeCalendar();
  });
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const el = e.target.closest?.('[title], [data-tip]');
    if (!el || el.matches?.('option, iframe')) { if (tipAnchor) hideTip(); return; }
    const text = readTipText(el);
    if (!text) { if (tipAnchor) hideTip(); return; }
    if (tipAnchor === el && tipEl) { tipEl.textContent = text; return; }
    clearTimeout(tipTimer);
    const delay = Date.now() - tipLastHide < 320 ? 60 : 280;
    tipTimer = setTimeout(() => showTip(el), delay);
  });
  document.addEventListener('pointerout', (e) => {
    if (!tipAnchor) return;
    const next = e.relatedTarget;
    if (!next || !tipAnchor.contains?.(next)) hideTip();
  });
  document.addEventListener('scroll', () => {
    hideTip();
    if (comboEl && comboInput) {
      if (comboInput.isConnected) positionPopover(comboEl, comboInput, { gap: 4, minWidth: Math.max(comboInput.offsetWidth, 180) });
      else closeCombo();
    }
    if (calEl && calTrigger) {
      if (calTrigger.isConnected) positionPopover(calEl, calTrigger, { gap: 6, minWidth: 248 });
      else closeCalendar();
    }
  }, true);
  window.addEventListener('resize', () => { closeCombo(); closeCalendar(); hideTip(); });
  window.addEventListener('blur', () => { closeCombo(); closeCalendar(); hideTip(); });
}
