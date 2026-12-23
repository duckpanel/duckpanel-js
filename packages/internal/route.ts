const idSegment = /^\d+$|^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$|^(?=.*\d)(?:[\da-f]{12,}|[a-z0-9_-]{16,})$/i;

export function routeName(path: string): string {
  return path.split(/[?#]/, 1)[0]!.split('/')
    .map(segment => idSegment.test(segment) ? '*' : segment)
    .join('/');
}

export function endpointName(url: string): string | undefined {
  try {
    const { protocol, host, pathname } = new URL(url);
    if (protocol === 'http:' || protocol === 'https:') return host + routeName(pathname);
  } catch {
    // Ignore malformed URLs.
  }
}
