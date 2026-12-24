export function screenBlocked(patterns: string[], screen: string | undefined): boolean {
  if (screen === undefined) return patterns.length > 0;
  return patterns.some(pattern => {
    const parts = pattern.split('*');
    if (parts.length === 1) return screen === pattern;
    const prefix = parts.shift()!;
    const suffix = parts.pop()!;
    if (!screen.startsWith(prefix) || !screen.endsWith(suffix)) return false;

    let offset = prefix.length;
    for (const part of parts) {
      const index = screen.indexOf(part, offset);
      if (index < 0) return false;
      offset = index + part.length;
    }
    return offset <= screen.length - suffix.length;
  });
}
