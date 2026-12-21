/**
 * Deterministic YAML patch applicator & standard unified diff generator.
 * Produces `git apply`-compatible unified diffs with zero external dependencies.
 */

function formatYamlValue(value) {
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'string') {
    if (/^[a-zA-Z0-9._-]+$/.test(value)) {
      return value;
    }
    return `'${value.replaceAll("'", "''")}'`;
  }
  return String(value);
}

function getLeadingSpaces(line) {
  let i = 0;
  while (i < line.length && line[i] === ' ') i += 1;
  return line.slice(0, i);
}

/**
 * Apply all auto-fixable patches from findings onto `sourceText`.
 * Returns `{ patchedText, appliedCount, unifiedDiff }`.
 */
export function generateWorkflowPatch(filePath, sourceText, findings) {
  const normalized = sourceText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const originalLines = hadTrailingNewline
    ? normalized.slice(0, -1).split('\n')
    : normalized.split('\n');

  const patchable = findings.filter((f) => f.patch && typeof f.patch === 'object');
  if (patchable.length === 0) {
    return {
      patchedText: normalized,
      appliedCount: 0,
      unifiedDiff: '',
    };
  }

  // Group operations by 1-indexed anchor line so we can apply deterministically
  // without invalidating line numbers.
  const replacements = new Map(); // lineNum -> string[] (replacement lines)
  const insertionsAfter = new Map(); // lineNum -> string[] (lines inserted after lineNum)
  const createdWithForStep = new Set();

  function addInsertAfter(lineNum, linesToAdd) {
    const safeLine = Math.max(1, Math.min(lineNum, originalLines.length));
    const existing = insertionsAfter.get(safeLine) ?? [];
    existing.push(...linesToAdd);
    insertionsAfter.set(safeLine, existing);
  }

  let appliedCount = 0;

  for (const finding of patchable) {
    const p = finding.patch;

    if (p.type === 'add-concurrency') {
      addInsertAfter(p.afterLine, [
        '',
        'concurrency:',
        '  group: ${{ github.workflow }}-${{ github.ref }}',
        '  cancel-in-progress: true',
      ]);
      appliedCount += 1;
      continue;
    }

    if (p.type === 'upgrade-concurrency-string') {
      const origLine = originalLines[p.line - 1] ?? '';
      const indent = getLeadingSpaces(origLine);
      const groupVal = p.group || '${{ github.workflow }}-${{ github.ref }}';
      replacements.set(p.line, [
        `${indent}concurrency:`,
        `${indent}  group: ${groupVal}`,
        `${indent}  cancel-in-progress: true`,
      ]);
      appliedCount += 1;
      continue;
    }

    if (p.type === 'enable-cancel-in-progress') {
      if (p.cancelLine) {
        const origLine = originalLines[p.cancelLine - 1] ?? '';
        const indent = getLeadingSpaces(origLine);
        replacements.set(p.cancelLine, [`${indent}cancel-in-progress: true`]);
      } else {
        const indent = ' '.repeat((p.blockIndent ?? 0) + 2);
        addInsertAfter(p.blockEndLine, [`${indent}cancel-in-progress: true`]);
      }
      appliedCount += 1;
      continue;
    }

    if (p.type === 'replace-key-value' && p.line) {
      const origLine = originalLines[p.line - 1] ?? '';
      const indent = getLeadingSpaces(origLine);
      const valStr =
        p.key === 'cache' && typeof p.value === 'string'
          ? `'${p.value}'`
          : formatYamlValue(p.value);
      replacements.set(p.line, [`${indent}${p.key}: ${valStr}`]);
      appliedCount += 1;
      continue;
    }

    if (p.type === 'add-step-with-key') {
      const valStr =
        p.key === 'cache' && typeof p.value === 'string'
          ? `'${p.value}'`
          : formatYamlValue(p.value);

      if (p.withEndLine) {
        const keyIndent = ' '.repeat((p.withIndent ?? p.stepIndent) + 2);
        addInsertAfter(p.withEndLine, [`${keyIndent}${p.key}: ${valStr}`]);
      } else {
        const stepIndentStr = ' '.repeat(p.stepIndent);
        const keyIndentStr = ' '.repeat(p.stepIndent + 2);
        const stepKey = `${p.stepEndLine}:${p.stepIndent}`;
        if (createdWithForStep.has(stepKey)) {
          addInsertAfter(p.stepEndLine, [`${keyIndentStr}${p.key}: ${valStr}`]);
        } else {
          createdWithForStep.add(stepKey);
          addInsertAfter(p.stepEndLine, [
            `${stepIndentStr}with:`,
            `${keyIndentStr}${p.key}: ${valStr}`,
          ]);
        }
      }
      appliedCount += 1;
      continue;
    }

    if (p.type === 'add-job-timeout') {
      const indent = ' '.repeat(p.jobIndent ?? 4);
      addInsertAfter(p.afterLine, [`${indent}timeout-minutes: ${p.value}`]);
      appliedCount += 1;
      continue;
    }
  }

  const patchedLines = [];
  for (let idx = 0; idx < originalLines.length; idx += 1) {
    const lineNum = idx + 1;
    if (replacements.has(lineNum)) {
      patchedLines.push(...replacements.get(lineNum));
    } else {
      patchedLines.push(originalLines[idx]);
    }
    if (insertionsAfter.has(lineNum)) {
      patchedLines.push(...insertionsAfter.get(lineNum));
    }
  }

  const patchedText = patchedLines.join('\n') + (hadTrailingNewline ? '\n' : '');
  const unifiedDiff = createUnifiedDiff(filePath, originalLines, patchedLines);

  return {
    patchedText,
    appliedCount,
    unifiedDiff,
  };
}

/**
 * Compute line-level LCS edit script between `oldLines` and `newLines`.
 */
function computeLineDiffOps(oldLines, newLines) {
  const m = oldLines.length;
  const n = newLines.length;

  // DP table for LCS lengths (workflow files are typically <1,000 lines; fast & exact)
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: 'equal', line: oldLines[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'delete', line: oldLines[i], oldLine: i + 1, newLine: j + 1 });
      i += 1;
    } else {
      ops.push({ type: 'insert', line: newLines[j], oldLine: i + 1, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'delete', line: oldLines[i], oldLine: i + 1, newLine: j + 1 });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'insert', line: newLines[j], oldLine: i + 1, newLine: j + 1 });
    j += 1;
  }

  return ops;
}

/**
 * Format a standard unified diff (`git apply` compatible) with `contextLines` of context.
 */
export function createUnifiedDiff(filePath, oldLines, newLines, contextLines = 3) {
  const ops = computeLineDiffOps(oldLines, newLines);
  const changedIndices = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx].type !== 'equal') changedIndices.push(idx);
  }

  if (changedIndices.length === 0) return '';

  // Group changed indices into hunks separated by more than 2 * contextLines equal lines
  const hunks = [];
  let hunkStart = Math.max(0, changedIndices[0] - contextLines);
  let hunkEnd = Math.min(ops.length - 1, changedIndices[0] + contextLines);

  for (let k = 1; k < changedIndices.length; k += 1) {
    const nextStart = Math.max(0, changedIndices[k] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changedIndices[k] + contextLines);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = nextEnd;
    } else {
      hunks.push([hunkStart, hunkEnd]);
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push([hunkStart, hunkEnd]);

  const cleanPath = String(filePath || 'workflow.yml').replace(/^\/+/, '');
  const out = [`--- a/${cleanPath}`, `+++ b/${cleanPath}`];

  for (const [start, end] of hunks) {
    const slice = ops.slice(start, end + 1);
    const oldCount = slice.filter((o) => o.type !== 'insert').length;
    const newCount = slice.filter((o) => o.type !== 'delete').length;

    const firstOld = slice.find((o) => o.type !== 'insert')?.oldLine ?? slice[0].oldLine;
    const firstNew = slice.find((o) => o.type !== 'delete')?.newLine ?? slice[0].newLine;

    const oldStart = oldCount === 0 ? Math.max(0, firstOld - 1) : firstOld;
    const newStart = newCount === 0 ? Math.max(0, firstNew - 1) : firstNew;

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      if (op.type === 'equal') out.push(` ${op.line}`);
      else if (op.type === 'delete') out.push(`-${op.line}`);
      else out.push(`+${op.line}`);
    }
  }

  return out.join('\n') + '\n';
}
