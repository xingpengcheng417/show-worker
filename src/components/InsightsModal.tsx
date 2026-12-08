import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  CalendarCheck2,
  ClipboardCopy,
  FileText,
  Flame,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import type { ActivityInsightsSummary, CalendarDayActivity } from '@/core/models';
import {
  DEFAULT_EXCLUDED_PROJECTS,
  getActivityInsights,
  getPresetDateRange,
} from '@/services/daily/dailyService';

const EXCLUDED_PROJECTS_KEY = 'showworker:daily-excluded-projects:v1';
const GIT_ROOTS_KEY = 'showworker:daily-git-roots:v1';

type EffortWindow = 'thisWeek' | 'thisMonth' | 'last30days';

function loadExcludedProjects(): string[] {
  try {
    const raw = localStorage.getItem(EXCLUDED_PROJECTS_KEY);
    if (!raw) return DEFAULT_EXCLUDED_PROJECTS;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((v) => String(v).trim()).filter(Boolean)
      : DEFAULT_EXCLUDED_PROJECTS;
  } catch {
    return DEFAULT_EXCLUDED_PROJECTS;
  }
}

function loadCustomGitRoots(): string[] | undefined {
  try {
    const raw = localStorage.getItem(GIT_ROOTS_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((v) => String(v).trim()).filter(Boolean)
      : undefined;
  } catch {
    return undefined;
  }
}

function getEffortRange(win: EffortWindow): { startDate: string; endDate: string } {
  if (win === 'thisWeek') return getPresetDateRange('thisWeek');
  if (win === 'thisMonth') return getPresetDateRange('thisMonth');
  const now = new Date();
  const end = getPresetDateRange('today', now).endDate;
  const startObj = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
  const start = getPresetDateRange('today', startObj).startDate;
  return { startDate: start, endDate: end };
}

interface InsightsModalProps {
  open: boolean;
  workspaceRoot?: string;
  onClose: () => void;
  onOpenReportFile: (filePath: string) => void;
  onBackfillDate: (date: string) => void;
  onNotify: (msg: string) => void;
}

export function InsightsModal({
  open,
  workspaceRoot,
  onClose,
  onOpenReportFile,
  onBackfillDate,
  onNotify,
}: InsightsModalProps) {
  const [effortWindow, setEffortWindow] = useState<EffortWindow>('thisMonth');
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ActivityInsightsSummary | null>(null);
  const [selectedDay, setSelectedDay] = useState<CalendarDayActivity | null>(null);

  const loadData = useCallback(async () => {
    if (!workspaceRoot) return;
    setLoading(true);
    try {
      const range = getEffortRange(effortWindow);
      const res = await getActivityInsights({
        workspaceRoot,
        calendarDaysBack: 84,
        effortStartDate: range.startDate,
        effortEndDate: range.endDate,
        excludedProjects: loadExcludedProjects(),
        gitRoots: loadCustomGitRoots(),
      });
      setData(res);
      if (res && res.calendarDays.length > 0) {
        setSelectedDay(res.calendarDays[res.calendarDays.length - 1]);
      }
    } catch (err) {
      onNotify(`加载研发看板失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [effortWindow, onNotify, workspaceRoot]);

  useEffect(() => {
    if (!open) return;
    void loadData();
  }, [open, loadData]);

  // 将 84 天日历排列成按周一对齐的周列矩阵（12~13 周 × 7 天）
  const heatmapWeeks = useMemo(() => {
    const days = data?.calendarDays ?? [];
    if (days.length === 0) return [];
    const firstDate = new Date(`${days[0].date}T00:00:00`);
    const firstDow = firstDate.getDay();
    const padBefore = firstDow === 0 ? 6 : firstDow - 1;
    const cells: Array<CalendarDayActivity | null> = [
      ...Array.from({ length: padBefore }, () => null),
      ...days,
    ];
    const weeks: Array<Array<CalendarDayActivity | null>> = [];
    for (let i = 0; i < cells.length; i += 7) {
      const slice = cells.slice(i, i + 7);
      while (slice.length < 7) slice.push(null);
      weeks.push(slice);
    }
    return weeks;
  }, [data]);

  if (!open) return null;

  const getCellStyle = (day: CalendarDayActivity | null): React.CSSProperties => {
    if (!day) {
      return { backgroundColor: 'transparent', borderColor: 'transparent' };
    }
    if (day.hasDailyReport) {
      if (day.deliveredItems >= 6) {
        return { backgroundColor: '#059669', borderColor: '#047857' };
      }
      if (day.deliveredItems >= 3) {
        return { backgroundColor: '#10b981', borderColor: '#059669' };
      }
      return { backgroundColor: '#6ee7b7', borderColor: '#34d399' };
    }
    // 未写日报但当天有 Git 提交或速记的工作日 -> 橙色提醒可补写
    if (day.gitCommitCount > 0 || day.memoCount > 0) {
      return {
        backgroundColor: 'rgba(245, 158, 11, 0.35)',
        borderColor: '#f59e0b',
      };
    }
    return {
      backgroundColor: 'var(--bg-code)',
      borderColor: 'var(--border-subtle)',
    };
  };

  const handleCopyEffortSummary = async () => {
    if (!data || data.projectEfforts.length === 0) return;
    const lines = [
      `【研发投入与产出概览（${data.startDate} 至 ${data.endDate}）】`,
      `已归档日报 ${data.totalReportDays} 篇 · 周报 ${data.weeklyReportCount} 篇`,
      '',
      ...data.projectEfforts.map(
        (p, idx) =>
          `${idx + 1}. ${p.projectName}（占比 ${p.sharePercent}%）：参建 ${p.reportDays} 天 · 交付 ${p.deliveredItems} 项${p.gitCommits > 0 ? ` · Git 提交 ${p.gitCommits} 次` : ''}`,
      ),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      onNotify('已复制周期项目投入摘要，可直接粘贴至周会/月报');
    } catch {
      onNotify('剪贴板写入失败');
    }
  };

  return (
    <div
      className="fixed inset-0 z-[65] flex items-center justify-center bg-black/50 p-4 no-print"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl rounded-2xl border shadow-2xl overflow-hidden text-xs flex flex-col max-h-[88vh]"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div
          className="px-4 py-3 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
        >
          <div className="flex items-center gap-2">
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center"
              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent-primary)' }}
            >
              <BarChart3 className="w-4 h-4" />
            </span>
            <div>
              <div className="font-semibold text-sm">研发打卡热力图 & 项目精力分布看板</div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                直观查看近 12 周日报归档与漏写日期（支持一键回溯补写）及各项目投入占比
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div
              className="flex items-center rounded-lg border p-0.5"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
            >
              {(
                [
                  ['thisWeek', '本周'],
                  ['thisMonth', '本月'],
                  ['last30days', '近 30 天'],
                ] as [EffortWindow, string][]
              ).map(([w, label]) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => setEffortWindow(w)}
                  className="px-2.5 py-1 rounded-md font-medium cursor-pointer"
                  style={
                    effortWindow === w
                      ? { backgroundColor: 'var(--accent-primary)', color: 'var(--accent-fg)' }
                      : { color: 'var(--text-muted)' }
                  }
                >
                  {label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => void loadData()}
              disabled={loading}
              className="p-1.5 rounded-lg border cursor-pointer hover:opacity-80 disabled:opacity-45"
              style={{ borderColor: 'var(--border-subtle)' }}
              title="刷新统计"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:opacity-75 cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-4 space-y-4 overflow-y-auto thin-scroll">
          {/* 顶部核心指标卡 */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div
              className="rounded-xl border p-3 space-y-1"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
            >
              <div style={{ color: 'var(--text-muted)' }}>周期已归档日报</div>
              <div className="text-lg font-bold font-editor-mono text-emerald-600">
                {data?.totalReportDays ?? 0} <span className="text-xs font-normal">篇</span>
              </div>
            </div>
            <div
              className="rounded-xl border p-3 space-y-1"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
            >
              <div style={{ color: 'var(--text-muted)' }}>周期已归档周报</div>
              <div className="text-lg font-bold font-editor-mono" style={{ color: 'var(--accent-primary)' }}>
                {data?.weeklyReportCount ?? 0} <span className="text-xs font-normal">篇</span>
              </div>
            </div>
            <div
              className="rounded-xl border p-3 space-y-1"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
            >
              <div style={{ color: 'var(--text-muted)' }}>活跃参建项目</div>
              <div className="text-lg font-bold font-editor-mono">
                {data?.projectEfforts.length ?? 0} <span className="text-xs font-normal">个</span>
              </div>
            </div>
            <div
              className="rounded-xl border p-3 space-y-1"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
            >
              <div style={{ color: 'var(--text-muted)' }}>周期漏写工作日</div>
              <div className="text-lg font-bold font-editor-mono text-amber-500">
                {data?.missingWorkdays.length ?? 0} <span className="text-xs font-normal">天</span>
              </div>
            </div>
          </div>

          {/* 12 周打卡热力图 + 选中日期操作条 */}
          <div
            className="rounded-2xl border p-4 space-y-3"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold">
                <Flame className="w-4 h-4 text-emerald-500" />
                <span>近 12 周日报打卡热力图（点击任意日期查看或一键回溯补写）</span>
              </div>
              <div className="flex items-center gap-3 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                <span className="flex items-center gap-1">
                  <span className="w-3 h-3 rounded-sm inline-block bg-emerald-500" />
                  已归档
                </span>
                <span className="flex items-center gap-1">
                  <span
                    className="w-3 h-3 rounded-sm border inline-block"
                    style={{
                      backgroundColor: 'rgba(245, 158, 11, 0.35)',
                      borderColor: '#f59e0b',
                    }}
                  />
                  有提交待补写
                </span>
                <span className="flex items-center gap-1">
                  <span
                    className="w-3 h-3 rounded-sm border inline-block"
                    style={{
                      backgroundColor: 'var(--bg-code)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  />
                  未记录
                </span>
              </div>
            </div>

            <div className="flex items-start gap-2 overflow-x-auto py-1">
              <div
                className="grid grid-rows-7 gap-1.5 pr-1 text-[10px] shrink-0"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="h-4 leading-4">周一</span>
                <span className="h-4 leading-4">周二</span>
                <span className="h-4 leading-4">周三</span>
                <span className="h-4 leading-4">周四</span>
                <span className="h-4 leading-4">周五</span>
                <span className="h-4 leading-4">周六</span>
                <span className="h-4 leading-4">周日</span>
              </div>

              <div className="flex gap-1.5">
                {heatmapWeeks.map((week, wIdx) => (
                  <div key={`w-${wIdx}`} className="grid grid-rows-7 gap-1.5">
                    {week.map((day, dIdx) => {
                      if (!day) {
                        return <div key={`empty-${dIdx}`} className="w-4 h-4" />;
                      }
                      const isSel = selectedDay?.date === day.date;
                      return (
                        <button
                          key={day.date}
                          type="button"
                          onClick={() => setSelectedDay(day)}
                          title={`${day.date}：${day.hasDailyReport ? `已归档日报（${day.deliveredItems} 条交付 · ${day.dailyCharCount} 字）` : '未写日报'}${day.gitCommitCount > 0 ? ` · Git 提交 ${day.gitCommitCount} 次` : ''}`}
                          className={`w-4 h-4 rounded-sm border cursor-pointer transition-transform hover:scale-110 ${
                            isSel ? 'ring-2 ring-blue-500' : ''
                          }`}
                          style={getCellStyle(day)}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            {selectedDay && (
              <div
                className="rounded-xl border px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <CalendarCheck2 className="w-3.5 h-3.5" style={{ color: 'var(--accent-primary)' }} />
                  <span className="font-editor-mono font-semibold">{selectedDay.date}</span>
                  {selectedDay.hasDailyReport ? (
                    <span className="text-emerald-600 font-medium">
                      已归档日报（{selectedDay.deliveredItems} 项交付 · {selectedDay.dailyCharCount} 字）
                    </span>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>
                      尚未归档日报
                      {selectedDay.gitCommitCount > 0
                        ? `（检测到当日有 ${selectedDay.gitCommitCount} 次本人 Git 提交）`
                        : ''}
                    </span>
                  )}
                </div>

                {selectedDay.hasDailyReport && selectedDay.dailyReportPath ? (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenReportFile(selectedDay.dailyReportPath!);
                      onClose();
                    }}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg border cursor-pointer hover:opacity-85 font-medium"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      backgroundColor: 'var(--bg-canvas)',
                    }}
                  >
                    <FileText className="w-3.5 h-3.5" />
                    <span>打开该日日报</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onBackfillDate(selectedDay.date);
                    }}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium cursor-pointer hover:opacity-90"
                    style={{
                      backgroundColor: 'var(--accent-primary)',
                      color: 'var(--accent-fg)',
                    }}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>一键回溯补写该日日报</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 项目精力分布排行 */}
          <div
            className="rounded-2xl border p-4 space-y-3"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-canvas)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold">
                项目精力投入与交付分布（{data?.startDate} 至 {data?.endDate}）
              </div>
              <button
                type="button"
                disabled={!data || data.projectEfforts.length === 0}
                onClick={() => void handleCopyEffortSummary()}
                className="flex items-center gap-1 px-2.5 py-1 rounded-lg border cursor-pointer hover:opacity-85 disabled:opacity-40"
                style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-sidebar)' }}
              >
                <ClipboardCopy className="w-3 h-3" />
                <span>复制周期投入摘要</span>
              </button>
            </div>

            {!data || data.projectEfforts.length === 0 ? (
              <div className="py-6 text-center" style={{ color: 'var(--text-muted)' }}>
                所选周期暂无项目归档或 Git 提交统计记录
              </div>
            ) : (
              <div className="space-y-2.5">
                {data.projectEfforts.map((proj) => (
                  <div key={proj.projectName} className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold">{proj.projectName}</div>
                      <div
                        className="flex items-center gap-2 text-[11px] font-editor-mono"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span>参建 {proj.reportDays} 天</span>
                        <span>·</span>
                        <span>交付 {proj.deliveredItems} 项</span>
                        {proj.gitCommits > 0 && (
                          <>
                            <span>·</span>
                            <span>Git {proj.gitCommits} 次</span>
                          </>
                        )}
                        {proj.memoItems > 0 && (
                          <>
                            <span>·</span>
                            <span>速记 {proj.memoItems} 条</span>
                          </>
                        )}
                        <span
                          className="font-bold ml-1"
                          style={{ color: 'var(--accent-primary)' }}
                        >
                          {proj.sharePercent}%
                        </span>
                      </div>
                    </div>
                    <div
                      className="w-full h-2 rounded-full overflow-hidden"
                      style={{ backgroundColor: 'var(--bg-code)' }}
                    >
                      <div
                        className="h-full rounded-full transition-all duration-300"
                        style={{
                          width: `${Math.max(3, proj.sharePercent)}%`,
                          backgroundColor: 'var(--accent-primary)',
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
