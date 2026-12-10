export type DiagramCompatType = 'mermaid' | 'flowchart-js' | 'sequence-js' | 'auto-header';

export interface PreparedDiagram {
  primaryCode: string;
  compatType: DiagramCompatType;
  badgeLabel: string;
}

export const EXPLICIT_DIAGRAM_LANGS = new Set<string>([
  'mermaid',
  'mmd',
  'mermaid-diagram',
  'flow',
  'flowchart',
  'sequence',
  'sequence-diagram',
  'seq',
  'gantt',
  'mindmap',
  'erdiagram',
  'classdiagram',
  'statediagram',
  'statediagram-v2',
  'gitgraph',
  'timeline',
  'pie',
  'journey',
  'graph',
]);

const MERMAID_SUBTYPE_HEADER_MAP: Record<string, string> = {
  gantt: 'gantt',
  mindmap: 'mindmap',
  erdiagram: 'erDiagram',
  classdiagram: 'classDiagram',
  statediagram: 'stateDiagram',
  'statediagram-v2': 'stateDiagram-v2',
  gitgraph: 'gitGraph',
  timeline: 'timeline',
  pie: 'pie',
  journey: 'journey',
  graph: 'graph TD',
};

const KNOWN_MERMAID_HEADER_RE =
  /^(?:flowchart(?:\s+(?:TB|TD|BT|RL|LR))?|graph(?:\s+(?:TB|TD|BT|RL|LR))?|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|gitGraph|journey|timeline|mindmap|pie|quadrantChart|requirementDiagram|xychart-beta|sankey-beta|architecture-beta|block-beta|kanban|packet-beta|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|zenuml)\b/i;

const BARE_FLOW_OR_GRAPH_RE = /^(\s*)(flowchart|graph)(\s*)$/i;
const DIRECTION_QUALIFIER_SET = new Set(['left', 'right', 'top', 'bottom']);

/**
 * 清理不可见字符（BOM、零宽字符、不间断空格）并统一为 LF 换行。
 */
export function cleanDiagramSource(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/[\u200B-\u200D\u2060]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
}

/**
 * 规范化围栏语言标识（去空白、小写、取首个 token）。
 */
export function normalizeFenceLang(language?: string): string {
  const token = (language ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '';
  return token.replace(/^\{|\}$/g, '');
}

/**
 * 判断围栏声明语言是否为已知图表/流程图语言。
 */
export function isExplicitDiagramLanguage(language?: string): boolean {
  const norm = normalizeFenceLang(language);
  return norm.length > 0 && EXPLICIT_DIAGRAM_LANGS.has(norm);
}

/**
 * 跳过前置 Frontmatter（---...---）与 %% 注释行，提取首条有效语法行及正文索引。
 */
function findFirstSignificantLine(lines: string[]): { index: number; line: string } {
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') {
    i += 1;
  }

  // 跳过 Mermaid YAML frontmatter: --- ... ---
  if (i < lines.length && lines[i].trim() === '---') {
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== '---') {
      j += 1;
    }
    if (j < lines.length) {
      i = j + 1;
    }
  }

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || trimmed.startsWith('%%')) {
      i += 1;
      continue;
    }
    return { index: i, line: trimmed };
  }
  return { index: -1, line: '' };
}

/**
 * 判断源码是否符合 Typora flowchart.js（`id=>type: label` + `->`）风格。
 */
export function isFlowchartJsDsl(source: string): boolean {
  const cleaned = cleanDiagramSource(source);
  const hasNodeDef =
    /^\s*[A-Za-z_][\w-]*\s*=>\s*(?:start|end|operation|condition|subroutine|inputoutput|parallel)\s*:/m.test(
      cleaned,
    );
  const hasEdge = /->/.test(cleaned);
  return hasNodeDef && hasEdge;
}

/**
 * 对未标注语言或标注为 `diagram` 的代码块进行启发式图表识别，避免误伤普通代码块。
 */
export function detectUntaggedDiagram(source: string): 'mermaid' | 'flowchart-js' | null {
  const cleaned = cleanDiagramSource(source);
  if (!cleaned) return null;

  if (isFlowchartJsDsl(cleaned)) {
    return 'flowchart-js';
  }

  const lines = cleaned.split('\n');
  const first = findFirstSignificantLine(lines);
  if (!first.line) return null;

  if (/^(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b/i.test(first.line)) {
    const hasMermaidEdge = /(?:-->|---|==>|-\.->|<-->|--o|--x)/.test(cleaned);
    return hasMermaidEdge ? 'mermaid' : null;
  }

  if (
    /^(?:sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|gitGraph|journey|timeline|xychart-beta|quadrantChart|sankey-beta|architecture-beta|block-beta|C4Context|C4Container|C4Component)\b/.test(
      first.line,
    )
  ) {
    return 'mermaid';
  }

  return null;
}

/**
 * 判断指定语言和源码的代码块是否应当作为图表渲染。
 */
export function isDiagramCodeBlock(
  language: string | undefined,
  source: string,
  allowUntagged = true,
): boolean {
  if (isExplicitDiagramLanguage(language)) {
    return true;
  }
  if (!allowUntagged) {
    return false;
  }
  const norm = normalizeFenceLang(language);
  if (norm === '' || norm === 'diagram') {
    return detectUntaggedDiagram(source) !== null;
  }
  return false;
}

function escapeMermaidQuotedLabel(label: string): string {
  return label.replace(/"/g, '&quot;').trim();
}

function formatFlowchartJsNode(id: string, nodeType: string, rawLabel: string): string {
  // 剔除 flowchart.js 尾部的超链接 (:>url) 与状态样式 (|past)
  const cleanLabel = rawLabel
    .replace(/:>.*$/, '')
    .replace(/\|[A-Za-z_][\w-]*\s*$/, '')
    .trim();
  const text = escapeMermaidQuotedLabel(cleanLabel || id);
  switch (nodeType.toLowerCase()) {
    case 'start':
    case 'end':
      return `${id}(["${text}"])`;
    case 'condition':
      return `${id}{"${text}"}`;
    case 'subroutine':
      return `${id}[["${text}"]]`;
    case 'inputoutput':
      return `${id}[/"${text}"/]`;
    case 'parallel':
      return `${id}{{"${text}"}}`;
    case 'operation':
    default:
      return `${id}["${text}"]`;
  }
}

/**
 * 将 Typora `flowchart.js` 语法转译为标准 Mermaid `flowchart TD`。
 */
export function transpileFlowchartJsToMermaid(source: string): string {
  const cleaned = cleanDiagramSource(source);
  const lines = cleaned.split('\n');
  const nodeLines: string[] = [];
  const edgeLines: string[] = [];
  const declaredIds = new Set<string>();
  const edgeSeen = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('#') || line.startsWith('%%')) {
      continue;
    }

    const nodeMatch = line.match(
      /^([A-Za-z_][\w-]*)\s*=>\s*(start|end|operation|condition|subroutine|inputoutput|parallel)\s*:\s*(.*)$/i,
    );
    if (nodeMatch) {
      const [, id, kind, label] = nodeMatch;
      if (!declaredIds.has(id)) {
        declaredIds.add(id);
        nodeLines.push(`  ${formatFlowchartJsNode(id, kind, label)}`);
      }
      continue;
    }

    if (line.includes('->')) {
      const segments = line.split('->').map((s) => s.trim()).filter(Boolean);
      const parsedSegs: Array<{ id: string; label: string }> = [];

      for (const seg of segments) {
        const segMatch = seg.match(/^([A-Za-z_][\w-]*)(?:\(([^)]*)\))?$/);
        if (!segMatch) continue;
        const id = segMatch[1];
        const rawQual = segMatch[2] ?? '';
        const meaningfulQuals = rawQual
          .split(',')
          .map((q) => q.trim())
          .filter((q) => q.length > 0 && !DIRECTION_QUALIFIER_SET.has(q.toLowerCase()));
        parsedSegs.push({ id, label: meaningfulQuals.join(', ') });
      }

      for (let k = 0; k + 1 < parsedSegs.length; k += 1) {
        const from = parsedSegs[k];
        const to = parsedSegs[k + 1];
        const edgeStmt = from.label
          ? `  ${from.id} -->|"${escapeMermaidQuotedLabel(from.label)}"| ${to.id}`
          : `  ${from.id} --> ${to.id}`;
        if (!edgeSeen.has(edgeStmt)) {
          edgeSeen.add(edgeStmt);
          edgeLines.push(edgeStmt);
        }
      }
    }
  }

  return ['flowchart TD', ...nodeLines, ...edgeLines].join('\n');
}

/**
 * 将 Typora `js-sequence-diagrams`（`sequence`）语法兼容转译为 Mermaid `sequenceDiagram`。
 */
export function transpileSequenceJsToMermaid(source: string): string {
  const cleaned = cleanDiagramSource(source);
  const lines = cleaned.split('\n');
  let title: string | null = null;
  const bodyLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      bodyLines.push('');
      continue;
    }

    const titleMatch = trimmed.match(/^Title\s*:\s*(.+)$/i);
    if (titleMatch && !title) {
      title = titleMatch[1].trim();
      continue;
    }

    // 已是 Mermaid 时序图头部行时跳过，避免重复声明
    if (/^sequenceDiagram\b/i.test(trimmed)) {
      continue;
    }

    // 将 A->B: text / A-->B: text 转为 Mermaid 的 ->> / -->>（保留已有的 ->> / -->>）
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx > 0 && !trimmed.startsWith('%%')) {
      const lhs = rawLine.slice(0, colonIdx);
      const rhs = rawLine.slice(colonIdx);
      if (!lhs.includes('->>') && !lhs.includes('-->>')) {
        const doubleArrowMatch = lhs.match(/^(.+?)-->(.*)$/);
        if (doubleArrowMatch) {
          bodyLines.push(`${doubleArrowMatch[1]}-->>${doubleArrowMatch[2]}${rhs}`);
          continue;
        }
        const singleArrowMatch = lhs.match(/^(.+?)->(.*)$/);
        if (singleArrowMatch) {
          bodyLines.push(`${singleArrowMatch[1]}->>${singleArrowMatch[2]}${rhs}`);
          continue;
        }
      }
    }

    bodyLines.push(rawLine);
  }

  const out: string[] = [];
  if (title) {
    out.push('---', `title: ${title}`, '---');
  }
  out.push('sequenceDiagram', ...bodyLines);
  return out.join('\n').trim();
}

function fixBareFlowHeader(source: string): string {
  const lines = source.split('\n');
  const first = findFirstSignificantLine(lines);
  if (first.index >= 0) {
    const bareMatch = lines[first.index].match(BARE_FLOW_OR_GRAPH_RE);
    if (bareMatch) {
      lines[first.index] = `${bareMatch[1]}${bareMatch[2]} TD${bareMatch[3]}`;
      return lines.join('\n');
    }
  }
  return source;
}

/**
 * 预处理任意围栏或无标签图表源码，输出 Mermaid 渲染主代码与兼容类型徽标。
 */
export function prepareDiagramForMermaid(
  rawSource: string,
  language?: string,
): PreparedDiagram {
  const cleaned = cleanDiagramSource(rawSource);
  const lang = normalizeFenceLang(language);
  const lines = cleaned.split('\n');
  const first = findFirstSignificantLine(lines);
  const hasMermaidHeader = KNOWN_MERMAID_HEADER_RE.test(first.line);

  if (lang === 'flow' || lang === 'flowchart' || (!lang && isFlowchartJsDsl(cleaned))) {
    if (hasMermaidHeader) {
      return {
        primaryCode: fixBareFlowHeader(cleaned),
        compatType: 'mermaid',
        badgeLabel: 'Mermaid 流程图',
      };
    }
    if (isFlowchartJsDsl(cleaned)) {
      return {
        primaryCode: transpileFlowchartJsToMermaid(cleaned),
        compatType: 'flowchart-js',
        badgeLabel: 'Flowchart 兼容',
      };
    }
    if (/(?:-->|---|==>|-\.->)/.test(cleaned)) {
      return {
        primaryCode: `flowchart TD\n${cleaned}`,
        compatType: 'auto-header',
        badgeLabel: 'Flowchart 兼容',
      };
    }
  }

  if (lang === 'sequence' || lang === 'sequence-diagram' || lang === 'seq') {
    if (/^sequenceDiagram\b/i.test(first.line)) {
      return {
        primaryCode: cleaned,
        compatType: 'mermaid',
        badgeLabel: 'Mermaid 时序图',
      };
    }
    return {
      primaryCode: transpileSequenceJsToMermaid(cleaned),
      compatType: 'sequence-js',
      badgeLabel: 'Sequence 时序图',
    };
  }

  const subtypeHeader = MERMAID_SUBTYPE_HEADER_MAP[lang];
  if (subtypeHeader) {
    if (hasMermaidHeader) {
      return {
        primaryCode: lang === 'graph' ? fixBareFlowHeader(cleaned) : cleaned,
        compatType: 'mermaid',
        badgeLabel: 'Mermaid 图表',
      };
    }
    return {
      primaryCode: `${subtypeHeader}\n${cleaned}`,
      compatType: 'auto-header',
      badgeLabel: `Mermaid (${lang})`,
    };
  }

  return {
    primaryCode: cleaned,
    compatType: 'mermaid',
    badgeLabel: 'Mermaid 图表',
  };
}

/**
 * 对带特殊字符但未加引号的节点标签 `[...]` / `{...}` / `(...)` 进行单行保守加引号修复。
 */
function quoteUnquotedFlowchartTokens(line: string): string {
  const SPECIAL_LABEL_CHAR_RE = /[()[\]{}/:@<>;,|#&]/;
  let out = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    // 1. 原样保留已有双引号字符串
    if (ch === '"') {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '"' && line[j - 1] !== '\\') {
          j += 1;
          break;
        }
        j += 1;
      }
      out += line.slice(i, j);
      i = j;
      continue;
    }

    // 2. 处理边标签 |...|，内部含括号或特殊符号时自动补全双引号
    if (ch === '|' && line[i + 1] !== '|') {
      let j = i + 1;
      while (j < line.length && line[j] !== '|') {
        j += 1;
      }
      if (j < line.length) {
        const inner = line.slice(i + 1, j);
        const trimmed = inner.trim();
        if (
          trimmed.length > 0 &&
          !(trimmed.startsWith('"') && trimmed.endsWith('"')) &&
          /[()[\]{}<>]/.test(trimmed)
        ) {
          out += `|"${trimmed.replace(/"/g, '&quot;')}"|`;
          i = j + 1;
          continue;
        }
      }
    }

    // 3. 识别节点标识符后面的形状定界符 ([ / { / ()
    if (/[A-Za-z0-9_.\-]/.test(ch)) {
      let idEnd = i;
      while (idEnd < line.length && /[A-Za-z0-9_.\-]/.test(line[idEnd])) {
        idEnd += 1;
      }
      const idToken = line.slice(i, idEnd);
      const opener = line[idEnd];

      if (opener === '[' || opener === '{' || opener === '(') {
        const nextChar = line[idEnd + 1];

        // 跳过双定界符高级形状（[(...)] / [[...]] / ((...)) / {{...}} / ([...]) / [/.../] / [\...\]）
        let doubleEnd = -1;
        if (opener === '[' && nextChar === '(') {
          doubleEnd = line.indexOf(')]', idEnd + 2);
        } else if (opener === '[' && nextChar === '[') {
          doubleEnd = line.indexOf(']]', idEnd + 2);
        } else if (opener === '[' && (nextChar === '/' || nextChar === '\\')) {
          const closeSlash = line.indexOf('/]', idEnd + 2);
          const closeBack = line.indexOf('\\]', idEnd + 2);
          const candidates = [closeSlash, closeBack].filter((idx) => idx >= 0);
          doubleEnd = candidates.length > 0 ? Math.min(...candidates) : -1;
        } else if (opener === '(' && nextChar === '(') {
          doubleEnd = line.indexOf('))', idEnd + 2);
        } else if (opener === '(' && nextChar === '[') {
          doubleEnd = line.indexOf('])', idEnd + 2);
        } else if (opener === '{' && nextChar === '{') {
          doubleEnd = line.indexOf('}}', idEnd + 2);
        }

        if (doubleEnd >= 0) {
          out += line.slice(i, doubleEnd + 2);
          i = doubleEnd + 2;
          continue;
        }

        const closer = opener === '[' ? ']' : opener === '{' ? '}' : ')';
        let depth = 1;
        let scan = idEnd + 1;
        let inInnerQuote = false;
        while (scan < line.length && depth > 0) {
          const cur = line[scan];
          if (cur === '"' && line[scan - 1] !== '\\') {
            inInnerQuote = !inInnerQuote;
          } else if (!inInnerQuote) {
            if (cur === opener) depth += 1;
            else if (cur === closer) depth -= 1;
          }
          scan += 1;
        }

        if (depth === 0) {
          const inner = line.slice(idEnd + 1, scan - 1);
          const trimmed = inner.trim();
          const alreadyQuoted = trimmed.startsWith('"') && trimmed.endsWith('"');
          if (!alreadyQuoted && trimmed.length > 0 && SPECIAL_LABEL_CHAR_RE.test(trimmed)) {
            out += `${idToken}${opener}"${trimmed.replace(/"/g, '&quot;')}"${closer}`;
          } else {
            out += line.slice(i, scan);
          }
          i = scan;
          continue;
        }
      }

      out += idToken;
      i = idEnd;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Stage-2 兜底语法修复：仅在首次 Mermaid 解析抛错时执行，兼容中文括号/斜杠/子图/缺失方向等常见书写。
 */
export function repairMermaidSyntax(code: string): string {
  let repaired = cleanDiagramSource(code)
    .replace(/——>/g, '-->')
    .replace(/—>/g, '-->')
    .replace(/<br\s*\/?>/gi, '<br/>');

  repaired = fixBareFlowHeader(repaired);

  const lines = repaired.split('\n');
  const first = findFirstSignificantLine(lines);
  if (!/^(?:flowchart|graph)\b/i.test(first.line)) {
    return repaired;
  }

  let subgraphSeq = 0;
  const fixedLines = lines.map((rawLine) => {
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed === '---' ||
      trimmed === 'end' ||
      trimmed.startsWith('%%') ||
      trimmed.startsWith('style ') ||
      trimmed.startsWith('classDef ') ||
      trimmed.startsWith('class ') ||
      trimmed.startsWith('linkStyle ') ||
      trimmed.startsWith('click ') ||
      trimmed.startsWith('direction ') ||
      trimmed.startsWith('accTitle') ||
      trimmed.startsWith('accDescr')
    ) {
      return rawLine;
    }

    const sgMatch = rawLine.match(/^(\s*)subgraph\s+(.+?)\s*$/);
    if (sgMatch) {
      const [, indent, rawTitle] = sgMatch;
      const alreadyStructured =
        /^[A-Za-z_][\w-]*\s*\[/.test(rawTitle) ||
        rawTitle.startsWith('"') ||
        /^[A-Za-z_][\w-]*$/.test(rawTitle);
      if (!alreadyStructured && /[\s():/.]/.test(rawTitle)) {
        subgraphSeq += 1;
        return `${indent}subgraph sg_${subgraphSeq}["${rawTitle.replace(/"/g, '&quot;')}"]`;
      }
      return rawLine;
    }

    return quoteUnquotedFlowchartTokens(rawLine);
  });

  return fixedLines.join('\n');
}

/**
 * 修正 Mermaid v11 生成的 SVG 外层尺寸属性，防止在 Flex / WebView2 容器中被压缩成 0px 不可见。
 */
export function normalizeMermaidSvg(svg: string): string {
  const vbMatch = svg.match(/\bviewBox=["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i);
  const viewBoxWidth = vbMatch ? Math.ceil(Number.parseFloat(vbMatch[1])) : 0;

  return svg.replace(/<svg\b([^>]*)>/i, (_full, rawAttrs: string) => {
    let attrs = rawAttrs
      .replace(/\swidth=["'][^"']*["']/gi, '')
      .replace(/\sheight=["']100%["']/gi, '');

    const styleMatch = attrs.match(/\sstyle=["']([^"']*)["']/i);
    if (styleMatch) {
      const cleanedStyle = styleMatch[1]
        .replace(/max-width\s*:\s*0(?:px|em|rem|%)?\s*;?/gi, '')
        .replace(/width\s*:\s*0(?:px|%)?\s*;?/gi, '')
        .replace(/height\s*:\s*[^;]+;?/gi, '')
        .trim();
      const normalizedStyle = [
        cleanedStyle ? cleanedStyle.replace(/;+$/, '') : '',
        'max-width: 100%',
        'height: auto',
      ]
        .filter(Boolean)
        .join('; ');
      attrs = attrs.replace(/\sstyle=["'][^"']*["']/i, ` style="${normalizedStyle};"`);
    } else {
      attrs += ' style="max-width: 100%; height: auto;"';
    }

    if (viewBoxWidth > 0 && Number.isFinite(viewBoxWidth)) {
      attrs += ` width="${viewBoxWidth}"`;
    }

    return `<svg${attrs}>`;
  });
}
