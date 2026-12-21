/**
 * The one web global Hermes may not have: `TextEncoder` (a body's byte length). It is installed
 * only when missing, before the client is built, so `init()` cannot throw on a phone.
 *
 * `crypto` is deliberately not touched, not even to complete it: a stand-in
 * `crypto.getRandomValues` would be read by the next library in the app as a CSPRNG. The ids
 * this SDK mints come from its own source (`ids.ts`), which the client is given.
 */

export function installWebGlobals(): void {
  if (typeof globalThis.TextEncoder === 'undefined') {
    globalThis.TextEncoder = Utf8Encoder as unknown as typeof TextEncoder;
  }
}

/** `TextEncoder`, for the two things a caller can ask of it: `encode` and `encodeInto`. */
class Utf8Encoder {
  readonly encoding = 'utf-8';

  encode(text = ''): Uint8Array {
    const bytes: number[] = [];
    for (const character of text) {
      let code = character.codePointAt(0) ?? 0xfffd;
      // A lone surrogate has no bytes of its own: the platform writes U+FFFD for it too.
      if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else if (code < 0x10000) {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      }
    }
    return Uint8Array.from(bytes);
  }

  /** Into an array the caller owns, stopping at the character that does not fit. */
  encodeInto(text: string, destination: Uint8Array): TextEncoderEncodeIntoResult {
    let read = 0;
    let written = 0;
    for (const character of text) {
      const bytes = this.encode(character);
      if (written + bytes.length > destination.length) break;
      destination.set(bytes, written);
      written += bytes.length;
      // `read` counts UTF-16 units, so a character that did not fit is not counted at all.
      read += character.length;
    }
    return { read, written };
  }
}
