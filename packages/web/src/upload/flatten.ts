/**
 * Metro's indexed map as one flat version 3 map. The sections are applied in order, each one's
 * own source and name indexes rebased into the merged lists, and its generated lines and columns
 * shifted by its offset. Two segments that land on the same generated column keep the later one,
 * as the source map spec says.
 *
 * Moved here from the React Native SDK's upload command, unchanged, because both SDKs upload
 * through this one command now.
 */

/** A command line that cannot go on: one line for the person, and a non-zero exit. */
export class Refused extends Error {}

/** A segment of a `mappings` line that would not name a source: a generated column only. */
interface Segment {
  column: number;
}

/** A segment that names a source (and optionally a name), positions absolute. */
interface MappedSegment extends Segment {
  source: number;
  line: number;
  sourceColumn: number;
  name?: number;
}

/** What one section of an indexed map carries. */
interface SectionMapShape {
  sections?: unknown;
  mappings?: string;
  sources?: string[];
  sourcesContent?: (string | null)[];
  names?: string[];
}

/** One section of an indexed map, as Metro writes them. */
interface IndexedSection {
  offset?: { line?: number; column?: number };
  url?: string;
  map?: SectionMapShape;
}

/** A map read from disk: flat, or indexed when `sections` is an array. */
export interface SourceMapShape {
  sections?: IndexedSection[];
  [key: string]: unknown;
}

export function flatten(map: SourceMapShape): SourceMapShape {
  const sections = map.sections;
  if (!Array.isArray(sections) || sections.length === 0) return map;

  const sources: string[] = [];
  const sourcesContent: (string | null)[] = [];
  const names: string[] = [];
  const lines: (Segment[] | undefined)[] = [];

  for (const section of sections) {
    if (section?.url && !section.map) {
      throw new Refused(
        `an indexed map's section only names a url (${JSON.stringify(section.url)}), and this command does not fetch maps, so it cannot upload this one flat`,
      );
    }
    if (!section?.map || typeof section.map !== 'object') {
      throw new Refused("an indexed map's section carries no map to merge");
    }
    if (Array.isArray(section.map.sections)) {
      throw new Refused(
        "an indexed map's section has sections of its own, and this command merges one level",
      );
    }
    if (typeof section.map.mappings !== 'string') {
      throw new Refused("an indexed map's section carries no mappings to merge");
    }

    const sourceBase = sources.length;
    const nameBase = names.length;
    sources.push(...(section.map.sources ?? []));
    sourcesContent.push(...(section.map.sourcesContent ?? section.map.sources?.map(() => null) ?? []));
    names.push(...(section.map.names ?? []));

    const offsetLine = section.offset?.line ?? 0;
    const offsetColumn = section.offset?.column ?? 0;
    decodeMappings(section.map.mappings).forEach((segments, index) => {
      const line = offsetLine + index;
      const onto = lines[line] ?? [];
      lines[line] = onto;
      for (const segment of segments) {
        const column = segment.column + (index === 0 ? offsetColumn : 0);
        if (isMapped(segment)) {
          const merged: MappedSegment = { ...segment, column, source: segment.source + sourceBase };
          if (segment.name !== undefined) merged.name = segment.name + nameBase;
          onto.push(merged);
        } else {
          onto.push({ column });
        }
      }
    });
  }

  const flat: SourceMapShape = { ...map };
  delete flat.sections;
  return {
    ...flat,
    sources,
    sourcesContent,
    names,
    mappings: encodeLines(lines),
  };
}

/** A segment of a `mappings` line that names a source: the guard `decodeMappings` relies on. */
function isMapped(segment: Segment): segment is MappedSegment {
  return 'source' in segment;
}

/** A mappings string as absolute segments per line (source, original line and column done). */
function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let source = 0;
  let line = 0;
  let column = 0;
  let name = 0;
  for (const group of mappings.split(';')) {
    const segments: Segment[] = [];
    let generated = 0;
    for (const text of group.split(',')) {
      if (!text) continue;
      const fields = decodeVlq(text);
      generated += fields[0] ?? 0;
      if (fields.length < 4) {
        segments.push({ column: generated });
        continue;
      }
      source += fields[1] ?? 0;
      line += fields[2] ?? 0;
      column += fields[3] ?? 0;
      const segment: MappedSegment = { column: generated, source, line, sourceColumn: column };
      if (fields.length >= 5) {
        name += fields[4] ?? 0;
        segment.name = name;
      }
      segments.push(segment);
    }
    lines.push(segments);
  }
  return lines;
}

/** Back to a mappings string: generated columns from the line's start, the rest as deltas. */
function encodeLines(lines: (Segment[] | undefined)[]): string {
  let source = 0;
  let line = 0;
  let column = 0;
  let name = 0;
  return lines
    .map((segments) => {
      let generated = 0;
      const sorted = [...(segments ?? [])].sort((left, right) => left.column - right.column);
      const kept = sorted.filter((segment, index) => sorted[index + 1]?.column !== segment.column);
      return kept
        .map((segment) => {
          const mapped = segment as MappedSegment;
          const fields = [mapped.column - generated];
          generated = mapped.column;
          if (mapped.source !== undefined) {
            fields.push(
              mapped.source - source,
              mapped.line - line,
              mapped.sourceColumn - column,
            );
            source = mapped.source;
            line = mapped.line;
            column = mapped.sourceColumn;
            if (mapped.name !== undefined) {
              fields.push(mapped.name - name);
              name = mapped.name;
            }
          }
          return fields.map(encodeVlq).join('');
        })
        .join(',');
    })
    .join(';');
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DIGITS = new Map([...BASE64].map((char, value) => [char, value]));

function decodeVlq(text: string): number[] {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const char of text) {
    const digit = DIGITS.get(char);
    if (digit === undefined) throw new Refused(`a source map with an unreadable mapping (${char})`);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
    } else {
      values.push(value & 1 ? -(value >>> 1) : value >>> 1);
      value = 0;
      shift = 0;
    }
  }
  return values;
}

function encodeVlq(number: number): string {
  let value = number < 0 ? (-number << 1) | 1 : number << 1;
  let text = '';
  do {
    let digit = value & 31;
    value >>>= 5;
    if (value > 0) digit |= 32;
    text += BASE64[digit];
  } while (value > 0);
  return text;
}
