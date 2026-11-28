// 分工只引用成员 ID。名单中的任何成员被移除时，整个阶段交还协调者。
export function roundRoles(settings, members) {
  const roles = settings.roles || {};
  const ids = new Set(members.map(m => m.id));
  const list = (value, allowEmpty) => Array.isArray(value) && (allowEmpty || value.length) && value.every(id => ids.has(id))
    ? [...new Set(value)] : null;
  return {
    plan: ids.has(roles.plan) ? roles.plan : null,
    review: Object.hasOwn(roles, 'review') ? list(roles.review, true) : settings.discuss === false ? [] : null,
    execute: list(roles.execute, false),
    verify: ids.has(roles.verify) ? roles.verify : null,
  };
}

export function patchRoles(settings, patch, members) {
  const roles = { ...settings.roles, ...patch.roles };
  if ('discuss' in patch && !Object.hasOwn(patch.roles || {}, 'review')) roles.review = patch.discuss === false ? [] : null;
  return roundRoles({ ...settings, roles }, members);
}
