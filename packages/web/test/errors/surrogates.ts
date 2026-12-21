/**
 * Whether `text` holds half of a surrogate pair: one half of an emoji, which `JSON.stringify`
 * writes as `\ud83d` and `serde_json` refuses, dropping the whole batch the report was in.
 */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Whether any string in `json` — the text a value travels as — holds a lone surrogate. It
 * looks at the parsed values, not the text: `JSON.stringify` escapes a lone surrogate, so a
 * plain scan of the text (or a `parse(stringify(x))` round trip) never sees one.
 */
export function jsonHasLoneSurrogate(json: string): boolean {
  let found = false;
  JSON.parse(json, (_key: string, value: unknown): unknown => {
    if (typeof value === 'string' && hasLoneSurrogate(value)) found = true;
    return value;
  });
  return found;
}
