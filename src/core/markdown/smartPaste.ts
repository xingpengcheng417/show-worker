/**
 * 检测剪贴板纯文本是否为来自 Excel / WPS / 金山表格 / DBeaver / Navicat 的多列 TSV 数据，
 * 若匹配则自动转换为对齐良好的 GFM Markdown 表格（数值列自动右对齐）。
 */
export function tryConvertTsvToMarkdownTable(rawText: string): string | null {
  if (!rawText || !rawText.includes('\t')) {
    return null;
  }

  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) return null;

  // 若本身已是 Markdown 表格或代码块，不重复转换
  if (normalized.startsWith('```') || /^\s*\|.*\|\s*$/m.test(normalized)) {
    return null;
  }

  const rawLines = normalized.split('\n').filter((l) => l.trim().length > 0);
  if (rawLines.length < 2) {
    return null;
  }

  // 排除代码缩进（制表符只出现在行首而行中无分列制表符）
  const rows = rawLines.map((line) => line.split('\t').map((cell) => cleanTableCell(cell)));
  const colCounts = rows.map((r) => r.length);
  const maxCols = Math.max(...colCounts);
  const minCols = Math.min(...colCounts);

  if (minCols < 2 || maxCols > 12) {
    return null;
  }
  // 行列数差异过大说明并非规整表格数据
  if (maxCols - minCols > 1) {
    return null;
  }

  const normalizedRows = rows.map((row) => {
    const padded = [...row];
    while (padded.length < maxCols) {
      padded.push('');
    }
    return padded;
  });

  const headers = normalizedRows[0].map((h, i) => h || `列 ${i + 1}`);
  const dataRows = normalizedRows.slice(1);

  // 判断每一列是否为纯数值/百分比/金额列，数值列使用 ---: 右对齐
  const alignments = headers.map((_, colIdx) => {
    let nonEmpty = 0;
    let numericHits = 0;
    for (const row of dataRows) {
      const val = row[colIdx].trim();
      if (!val || val === '-' || val === '--') continue;
      nonEmpty += 1;
      if (/^[+-]?[$¥€]?\d[\d,.]*(?:%|\s*(?:ms|s|MB|GB|KB|次|条|个|元))?$/i.test(val)) {
        numericHits += 1;
      }
    }
    return nonEmpty > 0 && numericHits === nonEmpty ? '---:' : ':---';
  });

  const headerLine = `| ${headers.join(' | ')} |`;
  const sepLine = `| ${alignments.join(' | ')} |`;
  const bodyLines = dataRows.map((row) => `| ${row.join(' | ')} |`);

  return [headerLine, sepLine, ...bodyLines].join('\n');
}

function cleanTableCell(cell: string): string {
  return cell
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 为 Ctrl+P 快速跳转计算文件名与相对路径的模糊匹配得分（不匹配返回 -1）
 */
export function fuzzyScoreFile(
  query: string,
  fileName: string,
  relativePath: string,
): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;

  const nameLower = fileName.toLowerCase();
  const pathLower = relativePath.replace(/\\/g, '/').toLowerCase();

  if (nameLower === q) return 1000;
  if (nameLower.startsWith(q)) return 800 - Math.min(100, nameLower.length);

  const nameIdx = nameLower.indexOf(q);
  if (nameIdx >= 0) {
    return 600 - nameIdx * 4 - Math.min(80, nameLower.length);
  }

  const pathIdx = pathLower.indexOf(q);
  if (pathIdx >= 0) {
    return 400 - Math.min(150, pathIdx * 2);
  }

  // 字符子序列匹配（如输入 "1208rb" 匹配 "2026-12-08-日报.md"）
  let qi = 0;
  let streak = 0;
  let score = 100;
  for (let i = 0; i < pathLower.length && qi < q.length; i += 1) {
    if (pathLower[i] === q[qi]) {
      qi += 1;
      streak += 1;
      score += streak * 5;
    } else {
      streak = 0;
    }
  }

  return qi === q.length ? score : -1;
}
