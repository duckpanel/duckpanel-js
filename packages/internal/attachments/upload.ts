import type { Held } from './attachments';

export const batchAnswer = Symbol('batchAnswer');

export function parseWanted(text: string): { id: string; token: string }[] | undefined {
  try {
    if (text.length > 65536 || new TextEncoder().encode(text).length > 65536) return;
    const items = JSON.parse(text)?.attachments;
    if (!Array.isArray(items)) return;
    return items.filter(item => typeof item?.id === 'string' && typeof item.token === 'string'
      && item.token.length && !/[\x00-\x1f\x7f-\x9f]/.test(item.token));
  } catch {
    return;
  }
}

export async function putAttachment(endpoint: string, key: string, item: Held, timeoutMs = 30000):
  Promise<'done' | 'retry' | 'drop'> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = endpoint + '/v1/attachments/' + encodeURIComponent(item.id) + '?key=' + encodeURIComponent(key);
    const { status } = await fetch(url, {
      method: 'PUT', redirect: 'error', signal: controller.signal,
      headers: { Authorization: 'Bearer ' + item.token, 'Content-Type': item.type },
      body: new Uint8Array(item.body),
    });
    if (status === 409 || (status >= 200 && status < 300)) return 'done';
    return status === 429 || (status >= 500 && status < 600) ? 'retry' : 'drop';
  } catch {
    return 'retry';
  } finally {
    clearTimeout(timer);
  }
}
