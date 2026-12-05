import { describe, expect, it } from 'vitest';
import {
  calcDownloadPercent,
  checkAppUpdate,
  compareSemver,
  isDirectInstallerUrl,
  shouldPromptUpdate,
} from '@/services/updater/updateService';

describe('自动更新辅助逻辑', () => {
  it('正确计算下载进度百分比并限制在 0~100', () => {
    expect(calcDownloadPercent(0, undefined)).toBe(0);
    expect(calcDownloadPercent(50, 0)).toBe(0);
    expect(calcDownloadPercent(256, 1024)).toBe(25);
    expect(calcDownloadPercent(1500, 1024)).toBe(100);
  });

  it('正确比较语义化版本号（含 v 前缀与多位数段）', () => {
    expect(compareSemver('v0.10.0', '0.2.0')).toBe(1);
    expect(compareSemver('0.1.0', 'v0.1.0')).toBe(0);
    expect(compareSemver('0.1.0', '0.1.1')).toBe(-1);
    expect(compareSemver('0.2.0', '0.2.0-beta.1')).toBe(1);
    expect(compareSemver('0.2.0-beta.2', '0.2.0-beta.1')).toBe(1);
  });

  it('跳过指定版本时不再弹窗提醒，新版本出现后恢复提醒', () => {
    expect(shouldPromptUpdate('0.2.0', undefined)).toBe(true);
    expect(shouldPromptUpdate('0.2.0', '0.2.0')).toBe(false);
    expect(shouldPromptUpdate('0.2.1', '0.2.0')).toBe(true);
  });

  it('非 Tauri 浏览器环境下优雅返回 unsupported', async () => {
    const res = await checkAppUpdate();
    expect(res).toEqual({ status: 'unsupported' });
  });

  it('仅对官方 GitHub Release 安装包直链启用应用内直接下载安装', () => {
    expect(
      isDirectInstallerUrl(
        'https://github.com/xingpengcheng417/show-worker/releases/download/v0.1.4/ShowWorker_0.1.4_x64-setup.exe',
      ),
    ).toBe(true);
    expect(
      isDirectInstallerUrl(
        'https://github.com/xingpengcheng417/show-worker/releases/download/v0.1.4/ShowWorker_0.1.4_universal.dmg',
      ),
    ).toBe(true);
    expect(
      isDirectInstallerUrl(
        'https://github.com/xingpengcheng417/show-worker/releases/tag/v0.1.4',
      ),
    ).toBe(false);
    expect(
      isDirectInstallerUrl('https://evil.example.com/ShowWorker_0.1.4_x64-setup.exe'),
    ).toBe(false);
  });
});
