const idSegment = /^\d+$|^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$|^(?=.*\d)(?:[\da-f]{12,}|[a-z0-9_-]{16,})$/i;

export function locationPath({ protocol, pathname }: { protocol: string; pathname: string }): string {
  return protocol === 'file:' ? deviceFile('file:' + pathname) ?? '/' : pathname;
}

export function deviceFile(file: string): string | undefined {
  if (!/^(?:file:|(?:[a-z]:)?[\\/])/i.test(file)) return file;
  const path = file.replace(/^file:/i, '').split(/[?#]/, 1)[0]!;
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  return name ? '/' + name : undefined;
}

/** A path that is empty once its query and fragment are dropped is named `/`. */
export function routeName(path: string): string {
  const route = path.split(/[?#]/, 1)[0]!;
  if (!route) return '/';
  return route.split('/')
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
