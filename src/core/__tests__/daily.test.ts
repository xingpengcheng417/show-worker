import { describe, expect, it } from 'vitest';
import {
  buildPeriodSynthesisPrompt,
  buildWeeklySynthesisPrompt,
  extractReportTitle,
  markdownToImPlainText,
} from '@/core/markdown/imFormatter';
import {
  fuzzyScoreFile,
  tryConvertTsvToMarkdownTable,
} from '@/core/markdown/smartPaste';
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
    // 2026-12-04 为周五，本周一为 2026-11-30
    expect(getPresetDateRange('thisWeek', fixedNow)).toEqual({
      startDate: '2026-11-30',
      endDate: '2026-12-04',
    });
    // 周日（2026-12-06）同样归属 2026-11-30 这一周
    expect(getPresetDateRange('thisWeek', new Date(2026, 11, 6, 18, 0, 0))).toEqual({
      startDate: '2026-11-30',
      endDate: '2026-12-06',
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

  it('将 Markdown 日报转换为干净的办公 IM 汇报纯文本', () => {
    const sampleMd = `---
author: dev
---
# 工作日报（2026-12-07）

## HES2
- 优化 **MDM 仪表盘** 慢查询接口，将 \`queryTimeout\` 降至 180ms。
- 修复 [导出报表](https://example.com) 内存占用过高问题。
  - 补充游标分页单测

## AMI
- [x] 完成配对 TMU 自动创建配置开关`;

    expect(extractReportTitle(sampleMd)).toBe('工作日报（2026-12-07）');
    const plain = markdownToImPlainText(sampleMd);
    expect(plain).toContain('【工作日报（2026-12-07）】');
    expect(plain).toContain('▍HES2');
    expect(plain).toContain('1. 优化 MDM 仪表盘 慢查询接口，将 queryTimeout 降至 180ms。');
    expect(plain).toContain('2. 修复 导出报表 内存占用过高问题。');
    expect(plain).toContain('  • 补充游标分页单测');
    expect(plain).toContain('▍AMI');
    expect(plain).toContain('☑ 完成配对 TMU 自动创建配置开关');
    expect(plain).not.toContain('**');
    expect(plain).not.toContain('`');
  });

  it('基于历史日报列表构造跨日去重的周报合成 Prompt', () => {
    const prompt = buildWeeklySynthesisPrompt({
      dateRangeLabel: '2026-12-01_2026-12-05',
      reports: [
        { dateLabel: '2026-12-01', markdown: '# 工作日报（2026-12-01）\n\n## HES2\n- 完成接口改造' },
        { dateLabel: '2026-12-02', markdown: '# 工作日报（2026-12-02）\n\n## HES2\n- 完成联调压测' },
      ],
      customInstruction: '控制在 400 字以内',
    });
    expect(prompt).toContain('# 工作周报（2026-12-01_2026-12-05）');
    expect(prompt).toContain('<daily_reports_archive>');
    expect(prompt).toContain('### 日报（2026-12-01）');
    expect(prompt).toContain('### 日报（2026-12-02）');
    expect(prompt).toContain('控制在 400 字以内');
  });

  it('正确计算本月、上月与本季度日期范围并构造月报与述职合成 Prompt', () => {
    const fixedNow = new Date(2026, 11, 8, 18, 0, 0); // 2026-12-08
    expect(getPresetDateRange('thisMonth', fixedNow)).toEqual({
      startDate: '2026-12-01',
      endDate: '2026-12-08',
    });
    expect(getPresetDateRange('lastMonth', fixedNow)).toEqual({
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    expect(getPresetDateRange('thisQuarter', fixedNow)).toEqual({
      startDate: '2026-10-01',
      endDate: '2026-12-08',
    });

    const reviewPrompt = buildPeriodSynthesisPrompt({
      kind: 'review',
      dateRangeLabel: '2026-10-01_2026-12-08',
      reports: [
        {
          kind: 'weekly',
          dateLabel: '2026-11-24_2026-11-28',
          markdown: '# 工作周报\n\n## HES2\n- 完成仪表盘慢查询改造，耗时下降 65%',
        },
        {
          kind: 'daily',
          dateLabel: '2026-12-08',
          markdown: '# 工作日报\n\n## AMI\n- 完成配对 TMU 开关上线验证',
        },
      ],
    });
    expect(reviewPrompt).toContain('# 研发工作述职与核心成果总结（2026-10-01_2026-12-08）');
    expect(reviewPrompt).toContain('### 周报（2026-11-24_2026-11-28）');
    expect(reviewPrompt).toContain('### 日报（2026-12-08）');
    expect(reviewPrompt).toContain('交付结果与量化收益');
  });

  it('智能识别剪贴板 Excel/SQL TSV 表格并生成数值右对齐 GFM 表格', () => {
    const tsv = '项目\t处理事项\t耗时(ms)\t提升比例\nHES2\t慢查询优化\t180\t65.4%\nAMI\t批量归档\t95\t42%';
    const mdTable = tryConvertTsvToMarkdownTable(tsv);
    expect(mdTable).not.toBeNull();
    expect(mdTable).toContain('| 项目 | 处理事项 | 耗时(ms) | 提升比例 |');
    expect(mdTable).toContain('| :--- | :--- | ---: | ---: |');
    expect(mdTable).toContain('| HES2 | 慢查询优化 | 180 | 65.4% |');

    // 普通多行缩进代码不应误判为表格
    const codeSnippet = 'function demo() {\n\tconst x = 1;\n\treturn x + 2;\n}';
    expect(tryConvertTsvToMarkdownTable(codeSnippet)).toBeNull();
  });

  it('Ctrl+P 文档模糊检索按文件名命中优先打分', () => {
    const exactScore = fuzzyScoreFile('2026-12-08', '2026-12-08-日报.md', 'daily/2026-12-08-日报.md');
    const pathScore = fuzzyScoreFile('daily1208', '日报.md', 'daily/2026-12-08/日报.md');
    const missScore = fuzzyScoreFile('hes-sql', '2026-12-08-日报.md', 'daily/2026-12-08-日报.md');
    expect(exactScore).toBeGreaterThan(pathScore);
    expect(pathScore).toBeGreaterThan(0);
    expect(missScore).toBe(-1);
  });
});
