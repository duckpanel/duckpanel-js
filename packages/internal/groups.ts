export function validType(type: unknown): type is string {
  return typeof type === 'string' && /^[a-z0-9_]{1,40}$/.test(type);
}

export function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && [...id].length <= 255;
}

export function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

export function checkGroups(map: unknown): map is Record<string, string> {
  if (!plainObject(map)) return false;
  const entries = Object.entries(map);
  return entries.length <= 5 && entries.every(([type, id]) => validType(type) && validId(id));
}
