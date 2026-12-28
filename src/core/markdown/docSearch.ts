export interface DocSearchOptions {
  query: string;
  caseSensitive: boolean;
  regex: boolean;
}

export interface TextMatchRange {
  start: number;
  end: number;
}

export interface EditorFindState {
  total: number;
  activeIndex: number; // 0-based when total > 0, -1 when no matches
  error: string | null;
}

export const EMPTY_FIND_STATE: EditorFindState = {
  total: 0,
  activeIndex: -1,
  error: null,
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildSearchRegex(options: DocSearchOptions): {
  regex: RegExp | null;
  error: string | null;
} {
  if (!options.query) {
    return { regex: null, error: null };
  }
  const source = options.regex ? options.query : escapeRegExp(options.query);
  const flags = options.caseSensitive ? 'g' : 'gi';
  try {
    return { regex: new RegExp(source, flags), error: null };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return { regex: null, error: `正则无效：${raw}` };
  }
}

export function findTextMatches(
  text: string,
  options: DocSearchOptions,
  maxMatches = 2000,
): { matches: TextMatchRange[]; error: string | null } {
  const { regex, error } = buildSearchRegex(options);
  if (error || !regex || !text) {
    return { matches: [], error };
  }
  const matches: TextMatchRange[] = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    matches.push({ start: m.index, end: m.index + m[0].length });
    if (matches.length >= maxMatches) {
      break;
    }
  }
  return { matches, error: null };
}

export function computeReplacementText(
  matchedSlice: string,
  replacement: string,
  options: DocSearchOptions,
): string {
  if (!options.regex) {
    return replacement;
  }
  const source = options.query;
  const flags = options.caseSensitive ? '' : 'i';
  try {
    const singleRegex = new RegExp(source, flags);
    return matchedSlice.replace(singleRegex, replacement);
  } catch {
    return replacement;
  }
}
