import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, FilePlus2, FileDiff } from 'lucide-react';

export interface ParsedDiffLine {
  type: 'hunk' | 'ctx' | 'add' | 'del';
  oldLn: number | null;
  newLn: number | null;
  text: string;
}

export interface ParsedDiffFile {
  path: string;
  badge: 'M' | 'A' | 'D' | 'R';
  additions: number;
  deletions: number;
  lines: ParsedDiffLine[];
}

function decodeGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const escapes: Record<string, string> = { t: '\t', n: '\n', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v' };
  for (const token of value.slice(1, -1).match(/\\[0-7]{1,3}|\\.|[^\\]+/gs) ?? []) {
    if (/^\\[0-7]/.test(token)) bytes.push(parseInt(token.slice(1), 8));
    else bytes.push(...encoder.encode(token.startsWith('\\') ? (escapes[token[1]] ?? token.slice(1)) : token));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText.trim()) return [];
  const rawLines = diffText.replace(/\r\n/g, '\n').split('\n');
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let inHunk = false;
  let oldCursor = 0;
  let newCursor = 0;

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git ("(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/);
      const filePath = m ? decodeGitPath(m[2]).replace(/^b\//, '') : line.replace(/^diff --git\s+/, '');
      current = { path: filePath, badge: 'M', additions: 0, deletions: 0, lines: [] };
      files.push(current);
      inHunk = false;
      continue;
    }

    if (!current) {
      if (line.startsWith('+++ b/')) {
        current = { path: line.slice(6), badge: 'M', additions: 0, deletions: 0, lines: [] };
        files.push(current);
      }
      continue;
    }

    if (line.startsWith('new file mode')) {
      current.badge = 'A';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      current.badge = 'D';
      continue;
    }
    if (line.startsWith('rename to ')) {
      current.badge = 'R';
      current.path = decodeGitPath(line.slice(10));
      continue;
    }
    // Inside a hunk, these prefixes can be actual added or deleted lines.
    if (!inHunk && (line.startsWith('--- ') || line.startsWith('+++ '))) continue;

    if (
      line.startsWith('index ') ||
      line.startsWith('old mode') ||
      line.startsWith('new mode') ||
      line.startsWith('similarity index') ||
      line.startsWith('rename from ')
    ) {
      continue;
    }

    if (line.startsWith('@@')) {
      const hm = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      inHunk = true;
      oldCursor = hm ? Number(hm[1]) : 1;
      newCursor = hm ? Number(hm[2]) : 1;
      current.lines.push({ type: 'hunk', oldLn: null, newLn: null, text: line });
      continue;
    }

    if (!inHunk || !line) continue;
    if (line.startsWith('+')) {
      current.additions++;
      current.lines.push({ type: 'add', oldLn: null, newLn: newCursor++, text: line });
    } else if (line.startsWith('-')) {
      current.deletions++;
      current.lines.push({ type: 'del', oldLn: oldCursor++, newLn: null, text: line });
    } else if (line.startsWith('\\ No newline')) {
      current.lines.push({ type: 'ctx', oldLn: null, newLn: null, text: line });
    } else {
      current.lines.push({ type: 'ctx', oldLn: oldCursor++, newLn: newCursor++, text: line });
    }
  }

  return files;
}

interface SplitRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
  hunkText?: string;
}

function toSplitRows(lines: ParsedDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.type === 'hunk') {
      rows.push({ left: null, right: null, hunkText: l.text });
      i++;
      continue;
    }
    if (l.type === 'ctx') {
      rows.push({ left: l, right: l });
      i++;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === 'del') {
      dels.push(lines[i++]);
    }
    while (i < lines.length && lines[i].type === 'add') {
      adds.push(lines[i++]);
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return rows;
}

interface Props {
  diffText: string;
  statusLines: string[];
  mode: 'unified' | 'split';
  focusFilePath?: string | null;
}

const BADGE_STYLE: Record<ParsedDiffFile['badge'], { bg: string; color: string }> = {
  M: { bg: 'var(--warning-soft)', color: 'var(--warning)' },
  A: { bg: 'var(--success-soft)', color: 'var(--success)' },
  D: { bg: 'var(--danger-soft)', color: 'var(--danger)' },
  R: { bg: 'var(--info-soft)', color: 'var(--info)' }
};

export function DiffViewer({ diffText, statusLines, mode, focusFilePath }: Props) {
  const files = useMemo(() => parseUnifiedDiff(diffText), [diffText]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  useEffect(() => {
    if (!focusFilePath) return;
    setCollapsed((prev) => ({ ...prev, [focusFilePath]: false }));
    const target = document.getElementById(`diff-file-${encodeURIComponent(focusFilePath)}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focusFilePath]);

  const untrackedFiles = useMemo(
    () =>
      statusLines
        .filter((s) => s.startsWith('?? '))
        .map((s) => decodeGitPath(s.slice(3).trim()))
        .filter((p) => !files.some((f) => f.path === p)),
    [statusLines, files]
  );

  const copyPath = (p: string) => {
    void navigator.clipboard?.writeText(p);
    setCopiedPath(p);
    window.setTimeout(() => setCopiedPath((cur) => (cur === p ? null : cur)), 1400);
  };

  const toggleAll = (collapse: boolean) => {
    const next: Record<string, boolean> = {};
    for (const f of files) next[f.path] = collapse;
    setCollapsed(next);
  };

  if (files.length === 0 && untrackedFiles.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
        {diffText.trim() ? (
          <pre className="text-left font-mono text-xs whitespace-pre-wrap text-[var(--text-secondary)]">{diffText}</pre>
        ) : (
          '当前工作树暂无可展示的文本差异（合并时将自动纳入所有新建/修改文件）。'
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Compact File Summary Bar */}
      {files.length > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
          <div className="flex items-center gap-2">
            <FileDiff className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>共 {files.length} 个差异文件</span>
            <span className="font-mono text-[11px] font-semibold text-[var(--success)]">
              +{files.reduce((s, f) => s + f.additions, 0)}
            </span>
            <span className="font-mono text-[11px] font-semibold text-[var(--danger)]">
              -{files.reduce((s, f) => s + f.deletions, 0)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => toggleAll(false)} className="aw-btn px-2 py-1 text-[11px]">
              全部展开
            </button>
            <button type="button" onClick={() => toggleAll(true)} className="aw-btn px-2 py-1 text-[11px]">
              全部折叠
            </button>
          </div>
        </div>
      )}

      {/* Untracked new files not yet in git diff */}
      {untrackedFiles.length > 0 && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <FilePlus2 className="h-3.5 w-3.5 text-[var(--success)]" />
            未跟踪的新建文件 ({untrackedFiles.length})
            <span className="font-normal text-[11px] text-[var(--text-muted)]">（合并时将自动纳入提交）</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {untrackedFiles.map((p) => (
              <span
                key={p}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--success-border)] bg-[var(--success-soft)] px-2 py-0.5 font-mono text-[11px] text-[var(--success)]"
              >
                A · {p}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Per-File Diff Cards */}
      {files.map((file) => {
        const isCollapsed = Boolean(collapsed[file.path]);
        const badgeStyle = BADGE_STYLE[file.badge];
        const splitRows = mode === 'split' && !isCollapsed ? toSplitRows(file.lines) : [];

        return (
          <div
            key={file.path}
            id={`diff-file-${encodeURIComponent(file.path)}`}
            className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
          >
            <div
              role="button"
              tabIndex={0}
              onClick={() => setCollapsed((prev) => ({ ...prev, [file.path]: !prev[file.path] }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setCollapsed((prev) => ({ ...prev, [file.path]: !prev[file.path] }));
                }
              }}
              className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-2 cursor-pointer select-none hover:bg-[var(--bg-hover)]"
            >
              <div className="flex min-w-0 items-center gap-2">
                {isCollapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                )}
                <span
                  className="grid h-4.5 w-4.5 shrink-0 place-items-center rounded text-[10px] font-bold"
                  style={{ background: badgeStyle.bg, color: badgeStyle.color }}
                >
                  {file.badge}
                </span>
                <span className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]" title={file.path}>
                  {file.path}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-2.5">
                <span className="font-mono text-[11px] tabular-nums">
                  <span className="font-semibold text-[var(--success)]">+{file.additions}</span>{' '}
                  <span className="font-semibold text-[var(--danger)]">-{file.deletions}</span>
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    copyPath(file.path);
                  }}
                  title="复制文件路径"
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  {copiedPath === file.path ? (
                    <Check className="h-3 w-3 text-[var(--success)]" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span className="hidden sm:inline">{copiedPath === file.path ? '已复制' : '复制路径'}</span>
                </button>
              </div>
            </div>

            {!isCollapsed && (
              <div className="overflow-x-auto">
                {mode === 'unified' ? (
                  <table className="w-full border-collapse font-mono text-[12px] leading-[1.55]">
                    <tbody>
                      {file.lines.map((line, i) => {
                        if (line.type === 'hunk') {
                          return (
                            <tr key={i} style={{ background: 'var(--accent-soft)' }}>
                              <td colSpan={3} className="px-3 py-1 text-[11px] text-[var(--text-secondary)]">
                                {line.text}
                              </td>
                            </tr>
                          );
                        }
                        const rowStyle =
                          line.type === 'add'
                            ? { background: 'var(--diff-add-bg)', color: 'var(--diff-add-text)' }
                            : line.type === 'del'
                              ? { background: 'var(--diff-del-bg)', color: 'var(--diff-del-text)' }
                              : { color: 'var(--text-primary)' };
                        const gutterBg =
                          line.type === 'add'
                            ? 'var(--diff-add-gutter)'
                            : line.type === 'del'
                              ? 'var(--diff-del-gutter)'
                              : 'transparent';
                        return (
                          <tr key={i} style={rowStyle}>
                            <td
                              className="w-10 select-none border-r border-[var(--border-subtle)] px-2 py-0.5 text-right text-[11px] text-[var(--text-muted)]"
                              style={{ background: gutterBg }}
                            >
                              {line.oldLn ?? ''}
                            </td>
                            <td
                              className="w-10 select-none border-r border-[var(--border-subtle)] px-2 py-0.5 text-right text-[11px] text-[var(--text-muted)]"
                              style={{ background: gutterBg }}
                            >
                              {line.newLn ?? ''}
                            </td>
                            <td className="px-3 py-0.5 whitespace-pre-wrap break-all">{line.text || ' '}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  <table className="w-full min-w-[680px] border-collapse font-mono text-[12px] leading-[1.55] table-fixed">
                    <tbody>
                      {splitRows.map((row, i) => {
                        if (row.hunkText) {
                          return (
                            <tr key={i} style={{ background: 'var(--accent-soft)' }}>
                              <td colSpan={4} className="px-3 py-1 text-[11px] text-[var(--text-secondary)]">
                                {row.hunkText}
                              </td>
                            </tr>
                          );
                        }
                        const leftDel = row.left?.type === 'del';
                        const rightAdd = row.right?.type === 'add';
                        return (
                          <tr key={i}>
                            <td
                              className="w-10 select-none border-r border-[var(--border-subtle)] px-2 py-0.5 text-right text-[11px] text-[var(--text-muted)]"
                              style={{ background: leftDel ? 'var(--diff-del-gutter)' : 'transparent' }}
                            >
                              {row.left?.oldLn ?? ''}
                            </td>
                            <td
                              className="w-1/2 border-r border-[var(--border-subtle)] px-2.5 py-0.5 whitespace-pre-wrap break-all"
                              style={
                                leftDel
                                  ? { background: 'var(--diff-del-bg)', color: 'var(--diff-del-text)' }
                                  : { color: 'var(--text-primary)' }
                              }
                            >
                              {row.left?.text ?? ''}
                            </td>
                            <td
                              className="w-10 select-none border-r border-[var(--border-subtle)] px-2 py-0.5 text-right text-[11px] text-[var(--text-muted)]"
                              style={{ background: rightAdd ? 'var(--diff-add-gutter)' : 'transparent' }}
                            >
                              {row.right?.newLn ?? ''}
                            </td>
                            <td
                              className="w-1/2 px-2.5 py-0.5 whitespace-pre-wrap break-all"
                              style={
                                rightAdd
                                  ? { background: 'var(--diff-add-bg)', color: 'var(--diff-add-text)' }
                                  : { color: 'var(--text-primary)' }
                              }
                            >
                              {row.right?.text ?? ''}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
