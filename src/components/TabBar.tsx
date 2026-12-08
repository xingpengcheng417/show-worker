import { ArrowLeftRight, Columns2, FileText, Search, X } from 'lucide-react';
import type { DocumentSession } from '@/core/models';

interface TabBarProps {
  tabs: DocumentSession[];
  activeUri?: string;
  splitUri?: string;
  onSelectTab: (uri: string) => void;
  onCloseTab: (uri: string) => void;
  onCloseOthers: (keepUri: string) => void;
  onOpenSplit: (uri?: string) => void;
  onSwapSplit: () => void;
  onCloseSplit: () => void;
  onOpenQuickSearch: () => void;
}

export function TabBar({
  tabs,
  activeUri,
  splitUri,
  onSelectTab,
  onCloseTab,
  onCloseOthers,
  onOpenSplit,
  onSwapSplit,
  onCloseSplit,
  onOpenQuickSearch,
}: TabBarProps) {
  if (tabs.length === 0) return null;

  return (
    <div
      className="h-8 shrink-0 px-2 border-b flex items-center justify-between gap-2 select-none no-print"
      style={{
        backgroundColor: 'var(--bg-sidebar)',
        borderColor: 'var(--border-subtle)',
      }}
    >
      {/* 左侧横向滚动标签条 */}
      <div className="flex items-center gap-1 overflow-x-auto thin-scroll min-w-0 py-0.5">
        {tabs.map((tab) => {
          const isActive = tab.uri === activeUri;
          const isSplit = tab.uri === splitUri;
          return (
            <div
              key={tab.uri}
              onClick={() => onSelectTab(tab.uri)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(tab.uri);
                }
              }}
              onDoubleClick={() => onOpenSplit(tab.uri)}
              title={`${tab.fileName}\n双击可在右侧分屏打开 · 鼠标中键关闭`}
              className="group flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs cursor-pointer shrink-0 border transition-colors"
              style={
                isActive
                  ? {
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-primary)',
                      fontWeight: 600,
                    }
                  : {
                      backgroundColor: 'transparent',
                      borderColor: 'transparent',
                      color: 'var(--text-muted)',
                    }
              }
            >
              <FileText
                className="w-3 h-3 shrink-0"
                style={{
                  color: isActive ? 'var(--accent-primary)' : 'var(--text-muted)',
                }}
              />
              <span className="max-w-[148px] truncate">{tab.fileName}</span>
              {isSplit && (
                <span
                  className="px-1 rounded text-[9px] font-medium"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent-primary)',
                  }}
                >
                  分屏
                </span>
              )}
              {tab.isDirty && (
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{ backgroundColor: 'var(--accent-primary)' }}
                  title="未保存修改"
                />
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.uri);
                }}
                className="p-0.5 rounded opacity-55 group-hover:opacity-100 hover:bg-black/10 cursor-pointer"
                title="关闭标签页"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
      </div>

      {/* 右侧秒跳与分屏控制动作 */}
      <div className="flex items-center gap-1 shrink-0">
        {tabs.length > 2 && activeUri && (
          <button
            type="button"
            onClick={() => onCloseOthers(activeUri)}
            className="hidden lg:inline-flex px-2 py-0.5 rounded text-[11px] cursor-pointer hover:opacity-80"
            style={{ color: 'var(--text-muted)' }}
            title="仅保留当前活动标签页"
          >
            关闭其他
          </button>
        )}

        <button
          type="button"
          onClick={onOpenQuickSearch}
          className="flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
          style={{
            borderColor: 'var(--border-subtle)',
            backgroundColor: 'var(--bg-canvas)',
            color: 'var(--text-muted)',
          }}
          title="按文件名模糊秒跳（Ctrl/⌘ + P）"
        >
          <Search className="w-3 h-3" />
          <span className="hidden sm:inline">跳转</span>
          <span className="hidden md:inline font-editor-mono text-[10px] opacity-75">Ctrl+P</span>
        </button>

        {splitUri ? (
          <>
            <button
              type="button"
              onClick={onSwapSplit}
              className="flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: 'var(--bg-canvas)',
                color: 'var(--text-primary)',
              }}
              title="交换左右分屏文档"
            >
              <ArrowLeftRight className="w-3 h-3" />
              <span className="hidden sm:inline">交换</span>
            </button>
            <button
              type="button"
              onClick={onCloseSplit}
              className="flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
              style={{
                borderColor: 'var(--accent-primary)',
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent-primary)',
              }}
              title="退出双栏对照模式"
            >
              <Columns2 className="w-3 h-3" />
              <span className="hidden sm:inline">关分屏</span>
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => onOpenSplit()}
            className="flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:opacity-85"
            style={{
              borderColor: 'var(--border-subtle)',
              backgroundColor: 'var(--bg-canvas)',
              color: 'var(--text-muted)',
            }}
            title="开启左右双栏分屏对照"
          >
            <Columns2 className="w-3 h-3" />
            <span className="hidden sm:inline">分屏对照</span>
          </button>
        )}
      </div>
    </div>
  );
}
