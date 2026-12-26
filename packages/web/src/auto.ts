/** The properties the SDK sets itself, on every event. */
export function autoProps(appVersion?: string): Record<string, unknown> {
  const props: Record<string, unknown> = { $platform: 'web', $os: detectOs() };
  if (appVersion) props.$app_version = appVersion;
  const userAgent = navigatorUserAgent();
  const osVersion = detectOsVersion(userAgent);
  if (osVersion) props.$os_version = osVersion;
  const browser = detectBrowser(userAgent);
  if (browser) props.$browser = browser;
  const screen = screenSize();
  if (screen) props.$screen = screen;
  const locale = localeName();
  if (locale) props.$locale = locale;
  return props;
}

/**
 * The environment a report from this page is from (§7.4): a page served from this machine is a
 * development one, whatever the build says. `init({environment})` overrides it.
 */
export function pageEnvironment(
  host: string = globalThis.location?.hostname ?? '',
): 'production' | 'development' {
  return host === 'localhost' || host === '127.0.0.1' ? 'development' : 'production';
}

/** A coarse OS name, from the UA-CH platform when the browser has it. */
function detectOs(): string {
  const nav = globalThis.navigator as
    | (Navigator & { userAgentData?: { platform?: string } })
    | undefined;
  const source = nav?.userAgentData?.platform ?? nav?.userAgent ?? '';
  const hints = source.toLowerCase();
  if (hints.includes('android')) return 'android';
  if (hints.includes('ios') || /iphone|ipad|ipod/.test(hints)) return 'ios';
  if (hints.includes('mac')) return 'macos';
  if (hints.includes('win')) return 'windows';
  if (hints.includes('linux') || hints.includes('x11')) return 'linux';
  return 'unknown';
}

/** The OS version the user agent names, or nothing: a hint that cannot be parsed is no hint. */
function detectOsVersion(userAgent: string): string | undefined {
  const android = /Android (\d+(?:\.\d+)?)/.exec(userAgent);
  if (android) return android[1];
  const ios = /(?:iPhone|CPU) OS (\d+(?:_\d+)*)/.exec(userAgent);
  if (ios) return ios[1]!.replace(/_/g, '.');
  const mac = /Mac OS X (\d+(?:[._]\d+)*)/.exec(userAgent);
  if (mac) return mac[1]!.replace(/_/g, '.');
  const windows = /Windows NT (\d+(?:\.\d+)?)/.exec(userAgent);
  if (windows) return windows[1];
  return undefined;
}

/** The browser's name, from the token that only it puts in the user agent. */
function detectBrowser(userAgent: string): string | undefined {
  if (/Edg\//.test(userAgent)) return 'edge';
  if (/OPR\//.test(userAgent)) return 'opera';
  if (/Firefox\//.test(userAgent)) return 'firefox';
  if (/Chrome\//.test(userAgent)) return 'chrome';
  if (/Safari\//.test(userAgent)) return 'safari';
  return undefined;
}

function navigatorUserAgent(): string {
  return globalThis.navigator?.userAgent ?? '';
}

function screenSize(): string | undefined {
  const screen = globalThis.screen;
  if (!screen) return undefined;
  return `${Math.round(screen.width)}x${Math.round(screen.height)}`;
}

function localeName(): string | undefined {
  return globalThis.navigator?.language || undefined;
}

export function webSource(): Record<string, string> {
  const props: Record<string, string> = {};
  if (!globalThis.location) return props;
  const referrer = globalThis.document?.referrer;
  if (referrer) {
    try {
      const host = new URL(referrer).hostname.toLowerCase();
      if (host && host !== location.hostname.toLowerCase()) props.$referrer_host = host;
    } catch {
      // Ignore malformed referrers.
    }
  }
  const query = new URLSearchParams(location.search);
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) {
    const value = query.get(key);
    if (value) props[`$${key}`] = [...value].slice(0, 100).join('');
  }
  return props;
}
