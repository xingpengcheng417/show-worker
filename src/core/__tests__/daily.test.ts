import { describe, expect, it } from 'vitest';
import type { DailyConversation } from '@/core/models';
import {
  DEFAULT_EXCLUDED_PROJECTS,
  formatDateRangeLabel,
  formatTokenCount,
  getPresetDateRange,
  groupConversationsByProject,
  isExcludedProjectName,
  isNonWorkConversation,
} from '@/services/daily/dailyService';

const sampleConvs: DailyConversation[] = [
  {
    id: 'antigravity:1',
    source: 'antigravity',
    title: '新增日报工作台',
    projectName: 'show-worker',
    startedAt: '2026-12-04 09:00:00',
    updatedAt: '2026-12-04 09:40:00',
    turnCount: 4,
    charCount: 300,
    preview: '完成 UI',
    turns: [],
  },
  {
    id: 'codex:2',
    source: 'codex',
    title: '排查导出超时',
    projectName: 'HES2',
    startedAt: '2026-12-04 10:00:00',
    updatedAt: '2026-12-04 10:25:00',
    turnCount: 6,
    charCount: 520,
    preview: '加复合索引',
    turns: [],
  },
  {
    id: 'claude:3',
    source: 'claude',
    title: '架构讨论',
    projectName: '通用 / 未归类',
    startedAt: '2026-12-04 11:00:00',
    updatedAt: '2026-12-04 11:10:00',
    turnCount: 2,
    charCount: 180,
    preview: '方案对比',
    turns: [],
  },
];

describe('AI 日报辅助逻辑', () => {
  it('正确计算今天、昨天与近 7 天日期范围', () => {
    const fixedNow = new Date(2026, 11, 4, 15, 30, 0);
    expect(getPresetDateRange('today', fixedNow)).toEqual({
      startDate: '2026-12-04',
      endDate: '2026-12-04',
    });
    expect(getPresetDateRange('yesterday', fixedNow)).toEqual({
      startDate: '2026-12-03',
      endDate: '2026-12-03',
    });
    expect(getPresetDateRange('last7days', fixedNow)).toEqual({
      startDate: '2026-11-28',
      endDate: '2026-12-04',
    });
    expect(formatDateRangeLabel('2026-12-04', '2026-12-04')).toBe('2026-12-04');
    expect(formatDateRangeLabel('2026-11-28', '2026-12-04')).toBe('2026-11-28_2026-12-04');
  });

  it('正确格式化 Token 数量显示', () => {
    expect(formatTokenCount(0)).toBe('0');
    expect(formatTokenCount(820)).toBe('820');
    expect(formatTokenCount(14500)).toBe('14.5K');
    expect(formatTokenCount(2_340_000)).toBe('2.34M');
  });

  it('按项目分组并支持手工重命名归类且未归类排在最后', () => {
    const groups = groupConversationsByProject(sampleConvs, {
      'claude:3': 'show-worker',
    });
    expect(groups.map((g) => g.projectName)).toEqual(['show-worker', 'HES2']);
    expect(groups[0].conversations.length).toBe(2);
    expect(groups[0].totalTurns).toBe(6);
  });

  it('未归类项目自动排在末尾', () => {
    const groups = groupConversationsByProject(sampleConvs);
    expect(groups[groups.length - 1].projectName).toBe('通用 / 未归类');
  });

  it('自动识别并排除非工作项目与个人杂项对话', () => {
    expect(isExcludedProjectName('show-work', DEFAULT_EXCLUDED_PROJECTS)).toBe(true);
    expect(isExcludedProjectName('workbuddy2api-hub', DEFAULT_EXCLUDED_PROJECTS)).toBe(true);
    expect(isExcludedProjectName('HES2', DEFAULT_EXCLUDED_PROJECTS)).toBe(false);

    expect(
      isNonWorkConversation(sampleConvs[0], 'show-worker', DEFAULT_EXCLUDED_PROJECTS, true),
    ).toBe(true);
    expect(
      isNonWorkConversation(sampleConvs[1], 'HES2', DEFAULT_EXCLUDED_PROJECTS, true),
    ).toBe(false);

    const personalConv: DailyConversation = {
      ...sampleConvs[2],
      title: '把 MuMu 模拟器代理弄好能上外网',
      preview: 'Clash Verge 配置',
    };
    expect(
      isNonWorkConversation(personalConv, '通用 / 未归类', DEFAULT_EXCLUDED_PROJECTS, true),
    ).toBe(true);
    expect(
      isNonWorkConversation(personalConv, '通用 / 未归类', DEFAULT_EXCLUDED_PROJECTS, false),
    ).toBe(false);
  });
});
