import { byteLength } from './errors/trail';

export const RESERVED_EVENTS: readonly string[] = [
  '$error', '$timing', '$app_start', '$screen_load', '$web_vitals', '$hang', '$frame_stats', '$network_stats',
  '$group_set',
];

export const RESERVED_PROPS = [
  '$session_start', '$groups', '$referrer_host', '$utm_source', '$utm_medium', '$utm_campaign',
  '$utm_term', '$utm_content',
];

export function dropReserved(props: Record<string, unknown>) {
  const clean = { ...props };
  let dropped = false;
  for (const key of RESERVED_PROPS) {
    if (Object.prototype.hasOwnProperty.call(clean, key)) {
      delete clean[key];
      dropped = true;
    }
  }
  return { props: clean, dropped };
}

function tooDeep(value: unknown, remaining = 3): boolean {
  if (value === null || typeof value !== 'object') return false;
  return remaining === 0 || Object.values(value).some(child => tooDeep(child, remaining - 1));
}

export function validateEvent(name: string, props: Record<string, unknown>): string | null {
  if (typeof name !== 'string' || !name || [...name].length > 255) {
    return 'event name must contain 1 to 255 characters';
  }

  try {
    // Check what JSON actually sends, including omitted properties and toJSON conversions.
    const values = Object.values(JSON.parse(JSON.stringify(props)));
    if (values.length > 255) return 'more than 255 properties';
    for (const value of values) {
      if (byteLength(JSON.stringify(value)) > 8192) return 'property value exceeds 8192 bytes';
      if (tooDeep(value)) return 'property value exceeds depth 3';
    }
  } catch {
    return 'properties cannot be encoded as JSON';
  }
  return null;
}
