import { describe, expect, it } from 'vitest';
import {
  buildSearchRegex,
  computeReplacementText,
  findTextMatches,
} from '../markdown/docSearch';

describe('docSearch', () => {
  it('supports case-insensitive and case-sensitive literal matching', () => {
    const text = 'ShowWorker showworker 日报 SHOWWORKER';
    const insensitive = findTextMatches(text, {
      query: 'showworker',
      caseSensitive: false,
      regex: false,
    });
    expect(insensitive.error).toBeNull();
    expect(insensitive.matches).toHaveLength(3);

    const sensitive = findTextMatches(text, {
      query: 'ShowWorker',
      caseSensitive: true,
      regex: false,
    });
    expect(sensitive.matches).toEqual([{ start: 0, end: 10 }]);
  });

  it('escapes regex metacharacters in literal mode and matches Chinese/English mixed text', () => {
    const text = '调用 api/v1/query?id=100(完成) [HES2]';
    const res = findTextMatches(text, {
      query: '?id=100(完成) [HES2]',
      caseSensitive: false,
      regex: false,
    });
    expect(res.error).toBeNull();
    expect(res.matches).toHaveLength(1);
    expect(text.slice(res.matches[0].start, res.matches[0].end)).toBe('?id=100(完成) [HES2]');
  });

  it('supports regex capture group replacement without corrupting literal $1', () => {
    expect(
      computeReplacementText('v1.3.2', 'v$1.$2', {
        query: 'v(\\d+)\\.(\\d+)\\.\\d+',
        caseSensitive: false,
        regex: true,
      }),
    ).toBe('v1.3');

    expect(
      computeReplacementText('abc', '$1-$&', {
        query: 'abc',
        caseSensitive: false,
        regex: false,
      }),
    ).toBe('$1-$&');
  });

  it('reports friendly error for invalid regex', () => {
    const built = buildSearchRegex({
      query: '(unclosed',
      caseSensitive: false,
      regex: true,
    });
    expect(built.regex).toBeNull();
    expect(built.error).toContain('正则无效');
  });

  it('does not loop infinitely on zero-width regex matches', () => {
    const res = findTextMatches('abc', {
      query: 'a*',
      caseSensitive: false,
      regex: true,
    });
    expect(res.error).toBeNull();
    expect(res.matches).toEqual([{ start: 0, end: 1 }]);

    const anchors = findTextMatches('hello', {
      query: '^',
      caseSensitive: false,
      regex: true,
    });
    expect(anchors.error).toBeNull();
    expect(anchors.matches).toEqual([]);
  });
});
