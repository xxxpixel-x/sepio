// Keep the argument boundaries and substitutions used by the stdio transport.
export const sensitiveKey = key => /key|token|secret|pass|auth|dsn|url|cookie/i.test(key);
export const expandMcpArg = (arg, env) => arg.replace(/\$\{(\w+)\}/g, (match, key) => Object.hasOwn(env, key) ? env[key] : match);
export const secretMask = '••••';
const placeholder = /^\$\{\w+\}$/;
const hide = value => value && !placeholder.test(value) ? secretMask : value;
const credentialName = key => /(?:key|token|secret|pass|password|passwd|pwd|auth|authorization|credential|cookie|dsn|signature|sig)$/i.test(key);

function redactUrl(text) {
  return text.replace(/([a-z][\w+.-]*:\/\/)[^/?#\s@]+@/gi, '$1' + secretMask + '@')
    .replace(/([?&#])([^&=#\s]+)=([^&#\s]*)/g, (match, sep, key, value) => {
      let name = key;
      try { name = decodeURIComponent(key); } catch { /* The URL may still be under edit. */ }
      return credentialName(name) ? sep + key + '=' + hide(value) : match;
    });
}

export function maskedLaunch(server, { expand = false, secretValues = [] } = {}) {
  const env = server.env || {}, keys = new Set(server.secretKeys);
  for (const spec of server.envKeys || []) if (spec.secret || spec.header) keys.add(spec.key);
  const publicEnv = Object.create(null), secrets = new Set(secretValues);
  for (const [key, v] of Object.entries(env)) {
    if (typeof v !== 'string') continue;
    if (keys.has(key) || sensitiveKey(key)) secrets.add(v);
    else publicEnv[key] = v;
  }
  for (const v of Object.values(server.headers || {})) if (typeof v === 'string') secrets.add(v);
  for (const i of server.secretArgs || []) if (typeof server.args?.[i] === 'string') secrets.add(server.args[i]);
  const literals = [...secrets].filter(v => v && !placeholder.test(v)).sort((a, b) => b.length - a.length);
  function redact(text) {
    const safe = redactUrl(text)
      .replace(/^(-*[\w.-]+)([:=]\s*)([\s\S]*)$/, (match, key, sep, v) => credentialName(key) ? key + sep + hide(v) : match)
      .replace(/\b(Bearer|Basic)(\s+)(\S+)/gi, (_, scheme, space, v) => scheme + space + hide(v));
    return literals.reduce((s, secret) => s.replaceAll(secret, secretMask), safe);
  }
  if ((server.transport ?? (server.url ? 'http' : 'stdio')) === 'http') return { url: redact(server.url || '') };
  const args = server.args || [];
  return { command: redact(server.command || ''), args: args.map((arg, i) => {
    if (server.secretArgs?.includes(i) || (i && /^--?[\w.-]+$/.test(args[i - 1]) && credentialName(args[i - 1]))) return hide(arg);
    return redact(expand ? expandMcpArg(arg, publicEnv) : arg);
  }) };
}
