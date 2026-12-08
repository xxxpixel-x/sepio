// 全局设置：语言、提醒和防睡眠开关、各命令行的路径、Gemini API key、OpenAI 兼容接口列表（可以同时给 Claude Code、pi 当模型来源）。保存在 data/settings.json。
// 桌面版里 API key 用系统加密（Electron safeStorage，绑定当前 Windows 账户）后再存盘。
import { t as tr } from './i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite, readVerified } from './persistence.mjs';
import { splitArgs, meta as acpMeta } from './engines/acp.mjs';
import { connectionOrigin, GEMINI_BASE_URL } from '../public/js/settings/connection-origin.js';

// paths 里有哪些键由调用方传入（命令行引擎的 id），这里不写死
const defaults = (pathKeys) => ({
  autoHandoffPct: 50,
  memoryOrganizer: null, // null | { engine: 'gemini' | 'openai:<providerId>', model: string }
  contextLimits: {},
  compactLimits: {},
  language: 'system',
  notify: true,    // AI 做完或等你处理时弹系统通知（桌面版）
  keepAwake: true, // 有 AI 在干活时不让电脑睡眠（桌面版）
  paths: Object.fromEntries(pathKeys.map((k) => [k, ''])),
  gemini: { apiKey: '', baseUrl: '' },
  providers: [], // [{ id, name, baseUrl, apiKey, model, anthropicUrl, claudeCode }]
  customAcp: [],
});

const validPct = (n) => Number.isInteger(n) && (n === 0 || (n >= 10 && n <= 95));
const validWindow = (n) => Number.isSafeInteger(n) && n >= 1024 && n <= 4000000;
const positiveLimits = (limits) => Object.fromEntries(Object.entries(limits || {}).filter(([, n]) => Number.isSafeInteger(n) && n > 0));
const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const textFields = (record, fields) => fields.every(k => record[k] == null || typeof record[k] === 'string');
const optionalList = (v, valid) => v == null || Array.isArray(v) && v.every(valid);
const validConnection = v => object(v) && textFields(v, ['id', 'name', 'baseUrl', 'anthropicUrl', 'model'])
  && (v.apiKey == null || typeof v.apiKey === 'string' || object(v.apiKey));
const validAcp = c => object(c) && textFields(c, ['id', 'name', 'command', 'color']) && optionalList(c.args, a => typeof a === 'string');
function parseSettings(bytes) {
  let raw;
  try { raw = JSON.parse(bytes); } catch { /* 不在报错中回显可能含有密钥的 JSON 片段 */ }
  if (!object(raw) || ['paths', 'contextLimits'].some(k => raw[k] != null && !object(raw[k]))
      || ('compactLimits' in raw && !object(raw.compactLimits))
      || (raw.paths && Object.values(raw.paths).some(v => typeof v !== 'string'))
      || (raw.gemini != null && !validConnection(raw.gemini))
      || !optionalList(raw.providers, validConnection) || !optionalList(raw.customAcp, validAcp)) {
    throw new SyntaxError(tr('设置文件格式不正确'));
  }
  return raw;
}
const parseMemoryOrganizer = (v) => {
  if (v == null || v === '') return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(tr('全局记忆整理模型配置格式不对'));
  const engine = str(v.engine, 100);
  if (!engine) return null;
  if (engine !== 'gemini' && !engine.startsWith('openai:')) throw new Error(tr('全局记忆整理模型仅支持 Gemini API 或 OpenAI 兼容接口'));
  return { engine, model: str(v.model, 100) };
};

export function acpLaunch(c) {
  const command = str(c.command, 1000);
  if (!command) throw new Error(c.name ? tr('「{0}」需要填写启动命令', [c.name]) : tr('请填写启动命令'));
  if (/[\r\n\0]/.test(c.command)) throw new Error(tr('启动命令不能包含换行或空字符'));
  const args = splitArgs(c.args).slice(0, 50).map((arg) => {
    if (arg.includes('\0')) throw new Error(tr('启动参数不能包含空字符'));
    return arg.slice(0, 1000);
  });
  return { command, args };
}

/**
 * @param opts.pathKeys   需要“程序位置”的引擎 id 列表
 * @param opts.protect / unprotect   API key 的加密 / 解密
 */
export function createSettings(file, { pathKeys = [], protect = (s) => ({ plain: s }), unprotect = (o) => o.plain ?? '' } = {}) {
  const DEFAULTS = defaults(pathKeys);
  let data = structuredClone(DEFAULTS);
  let settingsCorrupt = null, settingsReadError = null;

  const decodeKey = (v) => {
    if (!v || typeof v === 'string') return { apiKey: v || '' };
    try {
      const apiKey = unprotect(v);
      if (typeof apiKey === 'string' && (apiKey || v.plain === '')) return { apiKey };
    } catch { /* 密文保留到用户主动更换密钥或地址 */ }
    return { apiKey: '', keyCorrupt: true, rawKey: v };
  };
  const encodeConnection = ({ apiKey, keyCorrupt, rawKey, ...fields }) => ({
    ...fields, apiKey: keyCorrupt ? rawKey : apiKey ? protect(apiKey) : '',
  });
  function updatedKey(prev, input, sameOrigin) {
    if (typeof input === 'string' || !sameOrigin) return { apiKey: str(input) };
    return prev.keyCorrupt ? { apiKey: '', keyCorrupt: true, rawKey: prev.rawKey } : { apiKey: prev.apiKey || '' };
  }

  function load() {
    let raw;
    try {
      ({ value: raw } = readVerified(file, parseSettings, issue => { settingsCorrupt = issue; }));
    } catch (err) {
      if (err.code === 'ENOENT') raw = {};
      else if (err instanceof SyntaxError) {
        if (fs.statSync(file, { throwIfNoEntry: false })) {
          let stamp = Date.now();
          while (fs.existsSync(file + '.corrupt.' + stamp)) stamp++;
          const quarantine = file + '.corrupt.' + stamp;
          fs.renameSync(file, quarantine);
          settingsCorrupt = { source: 'reset', quarantine, reason: err.message };
        } else settingsCorrupt = { source: 'invalid-backup', file: file + '.bak', reason: err.message };
        raw = {};
      } else throw err;
    }
    data = {
      autoHandoffPct: validPct(raw.autoHandoffPct) ? raw.autoHandoffPct : 50,
      memoryOrganizer: (() => { try { return parseMemoryOrganizer(raw.memoryOrganizer); } catch { return null; } })(),
      contextLimits: positiveLimits(raw.contextLimits),
      compactLimits: positiveLimits(raw.compactLimits),
      language: ['system', 'zh', 'en'].includes(raw.language) ? raw.language : 'system',
      notify: raw.notify !== false,
      keepAwake: raw.keepAwake !== false,
      paths: { ...DEFAULTS.paths, ...raw.paths },
      gemini: { baseUrl: raw.gemini?.baseUrl || '', ...decodeKey(raw.gemini?.apiKey) },
      providers: (raw.providers || []).map(({ contextWindow, disabledImages, rawKey, keyCorrupt, ...p }) => ({ ...p, ...decodeKey(p.apiKey),
        ...(Array.isArray(disabledImages) && { disabledImages: [...new Set(disabledImages.filter(m => typeof m === 'string' && m))] }),
        ...(validWindow(contextWindow) ? { contextWindow } : {}) })),
      customAcp: raw.customAcp ?? [],
    };
  }
  function readSettings() {
    try { load(); settingsReadError = null; }
    catch (err) { settingsReadError = { code: err.code, message: err.message }; }
  }
  readSettings();

  function beforeEdit() {
    if (!settingsReadError) return false;
    readSettings();
    if (settingsReadError) throw new Error(tr('暂时无法读取设置：{0}', [settingsReadError.message]));
    return true;
  }

  function save() {
    const out = {
      autoHandoffPct: data.autoHandoffPct,
      memoryOrganizer: data.memoryOrganizer,
      contextLimits: { ...data.contextLimits },
      compactLimits: { ...data.compactLimits },
      language: data.language,
      notify: data.notify,
      keepAwake: data.keepAwake,
      paths: data.paths,
      gemini: encodeConnection(data.gemini),
      providers: data.providers.map(encodeConnection),
      customAcp: data.customAcp,
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(file, JSON.stringify(out, null, 2), parseSettings);
  }

  const keyView = ({ apiKey, keyCorrupt }) => ({ hasKey: !!apiKey, keyHint: apiKey ? `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}` : '',
    ...(keyCorrupt && { keyCorrupt: true }) });

  return {
    dir: path.dirname(file), // 数据目录：引擎自己的配置（pi、Claude Code 的独立配置目录）放这里
    get: () => data,
    get settingsCorrupt() { return settingsCorrupt; },
    get settingsReadError() { return settingsReadError; },
    rememberContextLimit(key, tokens) {
      if (!key || !Number.isSafeInteger(tokens) || tokens <= 0) return;
      beforeEdit();
      const previous = data.contextLimits;
      data.contextLimits = { ...previous, [key]: Math.min(previous[key] ?? Infinity, tokens) };
      try { save(); } catch (e) { data.contextLimits = previous; throw e; }
    },
    rememberCompactLimit(key, tokens) {
      if (typeof key !== 'string' || !key.trim() || !Number.isSafeInteger(tokens) || tokens <= 0) return;
      beforeEdit();
      const previous = data.compactLimits;
      data.compactLimits = { ...previous, [key]: tokens };
      try { save(); } catch (e) { data.compactLimits = previous; throw e; }
    },
    disableProviderImages(conn, model) {
      beforeEdit();
      const index = data.providers.findIndex((p) => p.id === conn.id && connectionOrigin(p.baseUrl) === connectionOrigin(conn.baseUrl));
      const current = data.providers[index];
      const modelName = model || conn.model || '';
      if (!current || current.images === false || current.disabledImages?.includes(modelName)) return;
      data.providers[index] = modelName ? { ...current, disabledImages: [...(current.disabledImages || []), modelName] }
        : { ...current, images: false };
      try { save(); } catch (e) { data.providers[index] = current; throw e; }
    },
    /** 给界面看的版本：不回传 key 本身 */
    publicView() {
      if (settingsReadError) readSettings();
      return {
        settingsCorrupt, settingsReadError,
        autoHandoffPct: data.autoHandoffPct,
        memoryOrganizer: data.memoryOrganizer ? { ...data.memoryOrganizer } : null,
        contextLimits: { ...data.contextLimits },
        compactLimits: { ...data.compactLimits },
        customAcp: structuredClone(data.customAcp),
        language: data.language,
        notify: data.notify,
        keepAwake: data.keepAwake,
        paths: data.paths,
        gemini: { baseUrl: data.gemini.baseUrl, ...keyView(data.gemini) },
        providers: data.providers.map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, model: p.model, ...(validWindow(p.contextWindow) ? { contextWindow: p.contextWindow } : {}), anthropicUrl: p.anthropicUrl || '', claudeCode: !!p.claudeCode, ...keyView(p) })),
      };
    },
    /** 局部更新。apiKey 传 undefined 表示不变，传 '' 表示清空。 */
    update(patch) {
      // 在临时默认值上编辑的整张连接表，不能覆盖刚读回的真实连接和密钥。
      if (beforeEdit() && ('gemini' in patch || 'providers' in patch || 'customAcp' in patch)) {
        throw Object.assign(new Error(tr('已重新读取设置，请核对连接后再保存。')), { status: 409 });
      }
      const previous = data;
      data = structuredClone(data);
      try {
        if ('autoHandoffPct' in patch) {
          if (!validPct(patch.autoHandoffPct)) throw new Error(tr('自动交接阈值必须是 0（关闭）或 10 到 95 之间的整数'));
          data.autoHandoffPct = patch.autoHandoffPct;
        }
        if ('memoryOrganizer' in patch) {
          data.memoryOrganizer = parseMemoryOrganizer(patch.memoryOrganizer);
        }
        if ('language' in patch) {
          if (!['system', 'zh', 'en'].includes(patch.language)) throw new Error(tr('无效的语言设置'));
          data.language = patch.language;
        }
        for (const k of ['notify', 'keepAwake']) if (typeof patch[k] === 'boolean') data[k] = patch[k];
        if (patch.paths) {
          for (const k of Object.keys(DEFAULTS.paths)) {
            if (k in patch.paths) data.paths[k] = str(patch.paths[k], 1000);
          }
        }
        if (patch.gemini) {
          const baseUrl = 'baseUrl' in patch.gemini ? str(patch.gemini.baseUrl) : data.gemini.baseUrl;
          const sameOrigin = connectionOrigin(baseUrl, GEMINI_BASE_URL) === connectionOrigin(data.gemini.baseUrl, GEMINI_BASE_URL);
          data.gemini = { baseUrl, ...updatedKey(data.gemini, patch.gemini.apiKey, sameOrigin) };
        }
        if (Array.isArray(patch.providers)) {
          const old = new Map(data.providers.map((p) => [p.id, p]));
          data.providers = patch.providers.slice(0, 20).map((p) => {
            const prev = old.get(p.id) || {};
            const window = 'contextWindow' in p ? p.contextWindow : prev.contextWindow;
            if (window != null && !validWindow(window)) throw new Error(tr('上下文窗口必须是 1024 到 4000000 之间的整数'));
            const name = str(p.name, 30).replace(/[@\s]/g, '');
            if (!name) throw new Error(tr('每个接口都需要一个名字'));
            // 也给 Claude Code 用：要有 Anthropic 兼容地址（没传这两项时保留原来的）
            const anthropicUrl = 'anthropicUrl' in p ? str(p.anthropicUrl) : prev.anthropicUrl || '';
            const baseUrl = 'baseUrl' in p ? str(p.baseUrl) : prev.baseUrl || '';
            const sameBase = connectionOrigin(baseUrl) === connectionOrigin(prev.baseUrl);
            const sameOrigins = sameBase && connectionOrigin(anthropicUrl) === connectionOrigin(prev.anthropicUrl);
            const claudeCode = 'claudeCode' in p ? p.claudeCode === true : !!prev.claudeCode;
            if (claudeCode && !anthropicUrl) throw new Error(tr('「{0}」要给 Claude Code 用，需要填 Anthropic 兼容地址', [name]));
            return {
              id: prev.id || randomUUID().slice(0, 8),
              name,
              ...(window != null ? { contextWindow: window } : {}),
              baseUrl,
              ...(sameBase && prev.images === false ? { images: false } : {}),
              ...(sameBase && prev.disabledImages?.length ? { disabledImages: prev.disabledImages } : {}),
              model: str(p.model, 100),
              ...(anthropicUrl ? { anthropicUrl } : {}),
              ...(claudeCode ? { claudeCode } : {}),
              ...updatedKey(prev, p.apiKey, sameOrigins),
            };
          });
        }
        if (Array.isArray(patch.customAcp)) {
          const old = new Map(data.customAcp.map((c) => [c.id, c]));
          data.customAcp = patch.customAcp.slice(0, 20).map((c) => {
            const name = str(c?.name, 30).replace(/[@\s]/g, '');
            if (!name) throw new Error(tr('每个自定义 AI 都需要一个名字'));
            const id = old.get(c.id)?.id || randomUUID().slice(0, 8);
            old.delete(id);
            let color = typeof c.color === 'string' ? c.color.trim() : c.color;
            if (color == null || color === '') color = acpMeta.color;
            if (typeof color !== 'string' || !/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color)) throw new Error(tr('「{0}」的颜色格式不对', [name]));
            if (color.length === 4) color = '#' + color.slice(1).replace(/./g, '$&$&');
            return { id, name, ...acpLaunch({ ...c, name }), color };
          });
        }
        save();
        return this.publicView();
      } catch (e) {
        data = previous;
        throw e;
      }
    },
  };
}
