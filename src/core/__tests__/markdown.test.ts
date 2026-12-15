import { describe, expect, it } from 'vitest';
import { applyLineEnding, detectLineEnding, normalizeToLf } from '@/core/markdown/eol';
import { combineFrontmatter, extractFrontmatter } from '@/core/markdown/frontmatter';
import {
  normalizeMermaidSvg,
  prepareDiagramForMermaid,
  repairMermaidSyntax,
  transpileFlowchartJsToMermaid,
  transpileSequenceJsToMermaid,
} from '@/core/markdown/mermaidCompat';
import {
  computeDocumentStats,
  extractOutline,
  extractRichBlocks,
  formatPosixRelativePath,
} from '@/core/markdown/outline';
import { formatShortcut, isApplePlatform } from '@/core/shortcuts/keymap';
import { parseHtmlImgTag } from '@/editor/wysiwyg/imageNodeView';
import { tauriStorageAdapter } from '@/services/platform/tauriAdapter';

describe('EOL 换行符检测与保真', () => {
  it('能正确识别 LF 与 CRLF 并原样还原', () => {
    expect(detectLineEnding('line1\nline2\n')).toBe('LF');
    expect(detectLineEnding('line1\r\nline2\r\n')).toBe('CRLF');
    expect(normalizeToLf('a\r\nb')).toBe('a\nb');
    expect(applyLineEnding('a\nb', 'CRLF')).toBe('a\r\nb');
    expect(applyLineEnding('a\r\nb', 'LF')).toBe('a\nb');
  });
});

describe('YAML Frontmatter 无损往返', () => {
  it('剥离并原样保留缩进和注释，保存时恢复目标换行符', () => {
    const raw = '---\r\ntitle: 测试文档\r\ntags:\r\n  - md\r\n---\r\n\r\n# 正文标题\r\n内容';
    const { frontmatterRaw, body } = extractFrontmatter(raw);
    expect(frontmatterRaw).toBe('title: 测试文档\ntags:\n  - md');
    expect(body).toBe('# 正文标题\n内容');

    const rebuilt = combineFrontmatter(frontmatterRaw, body, 'CRLF');
    expect(rebuilt).toBe(raw);
  });

  it('无 Frontmatter 时原样透传正文', () => {
    const raw = '# 仅标题\n段落';
    const { frontmatterRaw, body } = extractFrontmatter(raw);
    expect(frontmatterRaw).toBeUndefined();
    expect(combineFrontmatter(frontmatterRaw, body, 'LF')).toBe(raw);
  });
});

describe('大纲提取、富文本块与 POSIX 路径', () => {
  it('提取标题时自动忽略围栏代码块中的 # 注释', () => {
    const md = [
      '# 一级标题',
      '```bash',
      '# 这不是标题',
      'echo ok',
      '```',
      '## 二级标题',
      '### 三级标题',
    ].join('\n');

    const outline = extractOutline(md);
    expect(outline.map((o) => `${o.level}:${o.text}:${o.line}`)).toEqual([
      '1:一级标题:1',
      '2:二级标题:6',
      '3:三级标题:7',
    ]);
  });

  it('提取数学公式块与 Mermaid 块', () => {
    const md = '$$\nE = mc^2\n$$\n\n```mermaid\nflowchart LR\n  A --> B\n```';
    const blocks = extractRichBlocks(md);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ kind: 'math', source: 'E = mc^2' });
    expect(blocks[1]).toMatchObject({ kind: 'mermaid' });
  });

  it('兼容大小写/空格/波浪线/4反引号/引用块及 flow/sequence/无标签流程图提取', () => {
    const md = [
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '```Mermaid',
      'graph TD',
      '  C --> D',
      '```',
      '',
      '``` mermaid',
      'pie',
      '  "A": 50',
      '```',
      '',
      '~~~mermaid',
      'flowchart TD',
      '  E --> F',
      '~~~',
      '',
      '````mermaid',
      'flowchart TB',
      '  G --> H',
      '````',
      '',
      '```flow',
      'st=>start: 开始',
      'op=>operation: 处理',
      'st->op',
      '```',
      '',
      '```flowchart',
      'flowchart LR',
      '  I --> J',
      '```',
      '',
      '```sequence',
      'Title: 登录认证',
      'A->B: 请求 Token',
      '```',
      '',
      '> ```mermaid',
      '> flowchart LR',
      '>   K --> L',
      '> ```',
      '',
      '```',
      'flowchart TD',
      '  M --> N',
      '```',
      '',
      '```ts',
      'const flowchart = "plain typescript code";',
      '```',
      '',
      '```bash',
      'echo "not a diagram"',
      '```',
      '',
      '```',
      'plain text note without mermaid arrows',
      '```',
    ].join('\n');

    const blocks = extractRichBlocks(md);
    expect(blocks).toHaveLength(10);
    expect(blocks.every((b) => b.kind === 'mermaid')).toBe(true);
    expect(blocks.map((b) => b.language)).toEqual([
      'mermaid',
      'mermaid',
      'mermaid',
      'mermaid',
      'mermaid',
      'flow',
      'flowchart',
      'sequence',
      'mermaid',
      'mermaid',
    ]);
    expect(blocks[8].source).toBe('flowchart LR\n  K --> L');
  });

  it('将 Typora flowchart.js 语法兼容转译为 Mermaid flowchart TD', () => {
    const src = [
      'st=>start: 用户发起请求|past:>https://example.com',
      'op=>operation: 参数校验与鉴权',
      'cond=>condition: 是否通过?',
      'sub=>subroutine: 写入审计日志',
      'io=>inputoutput: 返回 JSON 响应',
      'para=>parallel: 并行通知',
      'e=>end: 结束流程',
      'st->op->cond',
      'cond(yes)->sub->io->e',
      'cond(no,right)->para',
      'para(path1, bottom)->e',
    ].join('\n');

    const mmd = transpileFlowchartJsToMermaid(src);
    expect(mmd).toContain('flowchart TD');
    expect(mmd).toContain('st(["用户发起请求"])');
    expect(mmd).toContain('op["参数校验与鉴权"]');
    expect(mmd).toContain('cond{"是否通过?"}');
    expect(mmd).toContain('sub[["写入审计日志"]]');
    expect(mmd).toContain('io[/"返回 JSON 响应"/]');
    expect(mmd).toContain('para{{"并行通知"}}');
    expect(mmd).toContain('e(["结束流程"])');
    expect(mmd).toContain('st --> op');
    expect(mmd).toContain('op --> cond');
    expect(mmd).toContain('cond -->|"yes"| sub');
    expect(mmd).toContain('cond -->|"no"| para');
    expect(mmd).toContain('para -->|"path1"| e');

    const prepared = prepareDiagramForMermaid(src, 'flow');
    expect(prepared.compatType).toBe('flowchart-js');
    expect(prepared.primaryCode).toContain('flowchart TD');
  });

  it('将 Typora sequence 语法兼容转译为 Mermaid sequenceDiagram', () => {
    const src = [
      'Title: 网关单点登录',
      'Client->Gateway: 登录请求',
      'Gateway-->Client: 返回 JWT',
      'Note right of Client: 缓存凭证',
    ].join('\n');

    const mmd = transpileSequenceJsToMermaid(src);
    expect(mmd).toContain('title: 网关单点登录');
    expect(mmd).toContain('sequenceDiagram');
    expect(mmd).toContain('Client->>Gateway: 登录请求');
    expect(mmd).toContain('Gateway-->>Client: 返回 JWT');
    expect(mmd).toContain('Note right of Client: 缓存凭证');

    const prepared = prepareDiagramForMermaid(src, 'sequence');
    expect(prepared.compatType).toBe('sequence-js');
  });

  it('Stage-2 语法兼容修复中文括号/斜杠/子图/缺失方向且不破坏有效复合形状', () => {
    const broken = [
      '\uFEFF\u200Bflowchart',
      '  subgraph 模块A (核心)',
      '    A[登录 (OAuth2)] --> B[API /v1/login]',
      '    B --> C{成功? (Y/N)}',
      '    C -->|通过 (200)| DB[("PG")]',
      '    DB --> Sub[["子流程"]]',
      '    Sub --> Circ(("开始"))',
      '  end',
    ].join('\n');

    const repaired = repairMermaidSyntax(broken);
    expect(repaired.startsWith('flowchart TD')).toBe(true);
    expect(repaired).toContain('subgraph sg_1["模块A (核心)"]');
    expect(repaired).toContain('A["登录 (OAuth2)"]');
    expect(repaired).toContain('B["API /v1/login"]');
    expect(repaired).toContain('C{"成功? (Y/N)"}');
    expect(repaired).toContain('|"通过 (200)"|');
    expect(repaired).toContain('DB[("PG")]');
    expect(repaired).toContain('Sub[["子流程"]]');
    expect(repaired).toContain('Circ(("开始"))');
  });

  it('修正 Mermaid SVG 尺寸属性避免 Flex 容器坍缩为 0px', () => {
    const rawSvg =
      '<svg id="sw_mmd_1" width="100%" style="max-width: 0px;" viewBox="0 0 640 320" xmlns="http://www.w3.org/2000/svg"><g></g></svg>';
    const normalized = normalizeMermaidSvg(rawSvg);
    expect(normalized).toContain('width="640"');
    expect(normalized).toContain('max-width: 100%; height: auto;');
    expect(normalized).not.toContain('max-width: 0px');
    expect(normalized).not.toContain('width="100%"');
  });

  it('统计中英文混排词数并标准化 POSIX 路径', () => {
    const stats = computeDocumentStats('你好 ShowWorker 世界');
    expect(stats.words).toBe(5);
    expect(formatPosixRelativePath('.\\assets\\my img.png', true)).toBe(
      './assets/my%20img.png',
    );
  });
});

describe('跨平台快捷键映射', () => {
  it('跨平台快捷键区分 Apple 与 Windows 修饰键文案', () => {
    expect(isApplePlatform('macos')).toBe(true);
    expect(isApplePlatform('windows')).toBe(false);
    expect(formatShortcut('Mod+Shift+F', 'macos')).toBe('⌘+⇧+F');
    expect(formatShortcut('Mod+/', 'windows')).toBe('Ctrl+/');
  });

  it('正确解析本地相对路径、含加号中文图片路径与行内 HTML img 标签', () => {
    expect(tauriStorageAdapter.resolveAssetUrl('doc_1', 'https://example.com/a.png')).toBe(
      'https://example.com/a.png',
    );
    expect(tauriStorageAdapter.resolveAssetUrl('doc_1', 'data:image/png;base64,AAA')).toBe(
      'data:image/png;base64,AAA',
    );
    expect(tauriStorageAdapter.resolveAssetUrl('doc_1', '//cdn.example.com/a.png')).toBe(
      'https://cdn.example.com/a.png',
    );

    const plusImgUrl = tauriStorageAdapter.resolveAssetUrl(
      'doc_1',
      './HES后端微服务架构图_1+4+1.png',
    );
    expect(plusImgUrl).toContain('md-asset');
    expect(decodeURIComponent(plusImgUrl)).toContain('doc_1/./HES后端微服务架构图_1+4+1.png');

    const parentRelUrl = tauriStorageAdapter.resolveAssetUrl('doc_1', '<../images/a b.svg>');
    expect(decodeURIComponent(parentRelUrl)).toContain('doc_1/../images/a b.svg');

    const fileUriUrl = tauriStorageAdapter.resolveAssetUrl('doc_1', 'file:///C:/tmp/arch 1+1.png');
    expect(decodeURIComponent(fileUriUrl)).toContain('doc_1/file:///C:/tmp/arch 1+1.png');

    expect(
      parseHtmlImgTag('<img src="./HES后端_1+4+1.svg" alt="架构图" width="80%" />'),
    ).toEqual({
      src: './HES后端_1+4+1.svg',
      alt: '架构图',
      title: '',
      width: '80%',
      height: undefined,
    });
    expect(parseHtmlImgTag("<img src='../assets/pic.png' width=640 height=480>")).toEqual({
      src: '../assets/pic.png',
      alt: '',
      title: '',
      width: '640',
      height: '480',
    });
    expect(parseHtmlImgTag('<span>hello</span>')).toBeNull();
    expect(parseHtmlImgTag('<img alt="no src" />')).toBeNull();
  });
});
