/**
 * Deterministic zero-dependency YAML 1.2 subset parser tailored for GitHub Actions workflows.
 * Tracks exact 1-indexed line numbers and line ranges for every key and sequence item
 * so downstream rules and patchers can emit exact diagnostics and unified diffs.
 */

export class YamlParseError extends Error {
  constructor(message, line) {
    super(line ? `YAML parse error at line ${line}: ${message}` : `YAML parse error: ${message}`);
    this.name = 'YamlParseError';
    this.line = line ?? null;
  }
}

/**
 * Strip inline `# ...` comments outside quotes and `${{ ... }}` expressions.
 */
export function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let exprDepth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inSingle) {
      if (ch === "'") {
        if (next === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }

    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "'" && exprDepth === 0) {
      inSingle = true;
      continue;
    }

    if (ch === '"' && exprDepth === 0) {
      inDouble = true;
      continue;
    }

    if (ch === '$' && next === '{' && raw[i + 2] === '{') {
      exprDepth += 1;
      i += 2;
      continue;
    }

    if (exprDepth > 0 && ch === '}' && next === '}') {
      exprDepth -= 1;
      i += 1;
      continue;
    }

    if (ch === '#' && exprDepth === 0 && (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
      return raw.slice(0, i).trimEnd();
    }
  }

  return raw.trimEnd();
}

/**
 * Find the mapping `key: value` separator index outside quotes and brackets/braces.
 * Returns -1 if the line is not a mapping entry.
 */
function findMappingColon(text) {
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (
      ch === ':' &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      (next === undefined || next === ' ' || next === '\t')
    ) {
      return i;
    }
  }
  return -1;
}

function unquoteKey(rawKey) {
  const trimmed = rawKey.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1));
  }
  return trimmed;
}

function unescapeDoubleQuoted(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '\\' && i + 1 < str.length) {
      const n = str[i + 1];
      if (n === 'n') out += '\n';
      else if (n === 'r') out += '\r';
      else if (n === 't') out += '\t';
      else if (n === '\\') out += '\\';
      else if (n === '"') out += '"';
      else out += n;
      i += 1;
    } else {
      out += str[i];
    }
  }
  return out;
}

/**
 * Split a comma-separated flow sequence/mapping body respecting quotes & nesting.
 */
function splitFlowElements(inner) {
  const parts = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    const next = inner[i + 1];

    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '\\' && next !== undefined) {
        current += next;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);

    if (ch === ',' && bracketDepth === 0 && braceDepth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    parts.push(current.trim());
  }
  return parts;
}

/**
 * Parse a YAML scalar or inline flow collection.
 */
export function parseScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === 'Null' || trimmed === 'NULL' || trimmed === '~') {
    return null;
  }

  if (trimmed === 'true' || trimmed === 'True' || trimmed === 'TRUE') return true;
  if (trimmed === 'false' || trimmed === 'False' || trimmed === 'FALSE') return false;

  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }

  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1));
  }

  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowElements(inner).map((el) => parseScalar(el));
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const pair of splitFlowElements(inner)) {
      const colonIdx = findMappingColon(pair);
      if (colonIdx === -1) {
        obj[unquoteKey(pair)] = null;
      } else {
        const k = unquoteKey(pair.slice(0, colonIdx));
        const v = pair.slice(colonIdx + 1).trim();
        obj[k] = parseScalar(v);
      }
    }
    return obj;
  }

  if (/^-?(?:0|[1-9]\d*)$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isSafeInteger(num)) return num;
  }

  if (/^-?(?:0|[1-9]\d*)\.\d+$/.test(trimmed)) {
    return Number(trimmed);
  }

  return trimmed;
}

function isBlockScalarHeader(val) {
  return /^[|>][+-]?\d*$/.test(val) || /^[|>]\d*[+-]?$/.test(val);
}

function countIndent(line) {
  let i = 0;
  while (i < line.length && line[i] === ' ') i += 1;
  return i;
}

function joinPath(base, key) {
  if (!base) return String(key);
  return `${base}.${key}`;
}

function joinIndex(base, idx) {
  return `${base}[${idx}]`;
}

/**
 * Parse a GitHub Actions YAML string into `{ data, lineMap, blockRanges, lines }`.
 */
export function parseYaml(source) {
  if (typeof source !== 'string') {
    throw new YamlParseError('YAML input must be a string');
  }

  const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  const lineMap = new Map();
  const blockRanges = new Map();

  // Precompute metadata for each line (0-indexed array, 1-indexed lineNum)
  const meta = rawLines.map((raw, idx) => {
    const lineNum = idx + 1;
    const indent = countIndent(raw);
    const trimmed = raw.trim();
    const isBlank = trimmed.length === 0;
    const isComment = !isBlank && trimmed.startsWith('#');
    const isDocMarker = !isBlank && (trimmed === '---' || trimmed === '...');
    return { raw, lineNum, indent, trimmed, isBlank, isComment, isDocMarker };
  });

  function nextSignificant(startIdx) {
    let i = startIdx;
    while (i < meta.length && (meta[i].isBlank || meta[i].isComment || meta[i].isDocMarker)) {
      i += 1;
    }
    return i;
  }

  function parseBlockScalar(header, parentIndent, startIdx) {
    const style = header[0]; // '|' or '>'
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
    const explicitIndentMatch = header.match(/(\d+)/);
    let contentIndent = explicitIndentMatch ? parentIndent + Number(explicitIndentMatch[1]) : null;

    const collected = [];
    let i = startIdx;
    let lastContentLine = startIdx; // 1-indexed fallback

    while (i < meta.length) {
      const m = meta[i];
      if (m.isBlank) {
        collected.push('');
        i += 1;
        continue;
      }
      if (m.indent <= parentIndent) {
        break;
      }
      if (contentIndent === null) {
        contentIndent = m.indent;
      }
      if (m.indent < contentIndent) {
        break;
      }
      collected.push(m.raw.slice(contentIndent));
      lastContentLine = m.lineNum;
      i += 1;
    }

    // Trim trailing empty lines according to chomp mode
    let trailingBlanks = 0;
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop();
      trailingBlanks += 1;
    }

    let text;
    if (style === '|') {
      text = collected.join('\n');
    } else {
      // Folded scalar '>'
      const folded = [];
      for (let k = 0; k < collected.length; k += 1) {
        const line = collected[k];
        if (k === 0) {
          folded.push(line);
        } else if (line === '' || collected[k - 1] === '') {
          folded.push('\n' + line);
        } else if (line.startsWith(' ') || collected[k - 1].startsWith(' ')) {
          folded.push('\n' + line);
        } else {
          folded.push(' ' + line);
        }
      }
      text = folded.join('');
    }

    if (chomp === 'clip' && collected.length > 0) {
      text += '\n';
    } else if (chomp === 'keep') {
      text += '\n'.repeat(trailingBlanks + (collected.length > 0 ? 1 : 0));
    }

    return { value: text, nextIdx: i, endLine: lastContentLine };
  }

  function parseMultilineFlow(firstText, startIdx, baseIndent) {
    let combined = firstText;
    let i = startIdx + 1;
    let endLine = meta[startIdx].lineNum;

    function isBalanced(str) {
      let inSingle = false;
      let inDouble = false;
      let b = 0;
      let c = 0;
      for (let k = 0; k < str.length; k += 1) {
        const ch = str[k];
        if (inSingle) {
          if (ch === "'" && str[k + 1] === "'") k += 1;
          else if (ch === "'") inSingle = false;
          continue;
        }
        if (inDouble) {
          if (ch === '\\') k += 1;
          else if (ch === '"') inDouble = false;
          continue;
        }
        if (ch === "'") inSingle = true;
        else if (ch === '"') inDouble = true;
        else if (ch === '[') b += 1;
        else if (ch === ']') b -= 1;
        else if (ch === '{') c += 1;
        else if (ch === '}') c -= 1;
      }
      return b <= 0 && c <= 0;
    }

    while (!isBalanced(combined) && i < meta.length) {
      const m = meta[i];
      if (!m.isBlank && !m.isComment) {
        if (m.indent < baseIndent && combined.trim().length > 0) break;
        const cleaned = stripInlineComment(m.raw.trim());
        combined += ' ' + cleaned;
        endLine = m.lineNum;
      }
      i += 1;
    }

    return { value: parseScalar(combined), nextIdx: i, endLine };
  }

  function isSequenceLine(trimmed) {
    return trimmed === '-' || trimmed.startsWith('- ') || trimmed.startsWith('-\t');
  }

  function parseNode(startIdx, minIndent, path, allowSameIndentSeq = false) {
    const idx = nextSignificant(startIdx);
    if (idx >= meta.length) {
      return { value: null, nextIdx: idx, endLine: meta[Math.min(startIdx, meta.length - 1)]?.lineNum ?? 1 };
    }

    const first = meta[idx];
    if (first.indent < minIndent) {
      return { value: null, nextIdx: idx, endLine: first.lineNum };
    }

    if (isSequenceLine(first.trimmed)) {
      return parseSequence(idx, first.indent, path);
    }

    const cleanedFirst = stripInlineComment(first.trimmed);
    const colonIdx = findMappingColon(cleanedFirst);
    if (colonIdx !== -1 && !allowSameIndentSeq) {
      return parseMapping(idx, first.indent, path);
    }
    if (colonIdx !== -1) {
      return parseMapping(idx, first.indent, path);
    }

    // Bare scalar node
    return { value: parseScalar(cleanedFirst), nextIdx: idx + 1, endLine: first.lineNum };
  }

  function parseSequence(startIdx, seqIndent, path) {
    const items = [];
    let i = startIdx;
    let lastEndLine = meta[startIdx].lineNum;

    while (i < meta.length) {
      i = nextSignificant(i);
      if (i >= meta.length) break;
      const m = meta[i];
      if (m.indent < seqIndent) break;
      if (m.indent > seqIndent) {
        throw new YamlParseError(`Unexpected indentation inside sequence`, m.lineNum);
      }
      if (!isSequenceLine(m.trimmed)) break;

      const itemIdx = items.length;
      const itemPath = joinIndex(path, itemIdx);
      lineMap.set(itemPath, m.lineNum);
      const itemStartLine = m.lineNum;

      const afterDashRaw = m.trimmed.length === 1 ? '' : m.trimmed.slice(2);
      const afterDash = stripInlineComment(afterDashRaw).trim();
      const itemContentIndent = m.indent + 2;

      if (afterDash === '') {
        // Nested block starts on the next line
        const nextSig = nextSignificant(i + 1);
        if (nextSig < meta.length && meta[nextSig].indent > seqIndent) {
          const child = parseNode(nextSig, meta[nextSig].indent, itemPath);
          items.push(child.value);
          blockRanges.set(itemPath, { startLine: itemStartLine, endLine: child.endLine, indent: seqIndent });
          lastEndLine = child.endLine;
          i = child.nextIdx;
        } else {
          items.push(null);
          blockRanges.set(itemPath, { startLine: itemStartLine, endLine: itemStartLine, indent: seqIndent });
          lastEndLine = itemStartLine;
          i += 1;
        }
        continue;
      }

      if (isBlockScalarHeader(afterDash)) {
        const block = parseBlockScalar(afterDash, m.indent, i + 1);
        items.push(block.value);
        blockRanges.set(itemPath, { startLine: itemStartLine, endLine: block.endLine, indent: seqIndent });
        lastEndLine = block.endLine;
        i = block.nextIdx;
        continue;
      }

      // Check if `- key: value` inline mapping start
      const colonIdx = findMappingColon(afterDash);
      if (colonIdx !== -1 && !afterDash.startsWith('{') && !afterDash.startsWith('[')) {
        const obj = {};
        const key = unquoteKey(afterDash.slice(0, colonIdx));
        const valText = afterDash.slice(colonIdx + 1).trim();
        const keyPath = joinPath(itemPath, key);
        lineMap.set(keyPath, m.lineNum);

        let itemEndLine = m.lineNum;
        if (valText === '') {
          const nextSig = nextSignificant(i + 1);
          if (nextSig < meta.length && meta[nextSig].indent > itemContentIndent) {
            const child = parseNode(nextSig, meta[nextSig].indent, keyPath);
            obj[key] = child.value;
            blockRanges.set(keyPath, { startLine: m.lineNum, endLine: child.endLine, indent: itemContentIndent });
            itemEndLine = child.endLine;
            i = child.nextIdx;
          } else if (
            nextSig < meta.length &&
            meta[nextSig].indent === itemContentIndent &&
            isSequenceLine(meta[nextSig].trimmed)
          ) {
            const child = parseSequence(nextSig, itemContentIndent, keyPath);
            obj[key] = child.value;
            blockRanges.set(keyPath, { startLine: m.lineNum, endLine: child.endLine, indent: itemContentIndent });
            itemEndLine = child.endLine;
            i = child.nextIdx;
          } else {
            obj[key] = null;
            blockRanges.set(keyPath, { startLine: m.lineNum, endLine: m.lineNum, indent: itemContentIndent });
            i += 1;
          }
        } else if (isBlockScalarHeader(valText)) {
          const block = parseBlockScalar(valText, itemContentIndent, i + 1);
          obj[key] = block.value;
          blockRanges.set(keyPath, { startLine: m.lineNum, endLine: block.endLine, indent: itemContentIndent });
          itemEndLine = block.endLine;
          i = block.nextIdx;
        } else if (
          (valText.startsWith('[') && !valText.endsWith(']')) ||
          (valText.startsWith('{') && !valText.endsWith('}'))
        ) {
          const flow = parseMultilineFlow(valText, i, itemContentIndent);
          obj[key] = flow.value;
          blockRanges.set(keyPath, { startLine: m.lineNum, endLine: flow.endLine, indent: itemContentIndent });
          itemEndLine = flow.endLine;
          i = flow.nextIdx;
        } else {
          obj[key] = parseScalar(valText);
          blockRanges.set(keyPath, { startLine: m.lineNum, endLine: m.lineNum, indent: itemContentIndent });
          i += 1;
        }

        // Parse remaining keys belonging to this sequence-item mapping
        const nextSig = nextSignificant(i);
        if (nextSig < meta.length && meta[nextSig].indent > seqIndent) {
          const contIndent = meta[nextSig].indent;
          const rest = parseMapping(nextSig, contIndent, itemPath, obj);
          itemEndLine = Math.max(itemEndLine, rest.endLine);
          i = rest.nextIdx;
        }

        items.push(obj);
        blockRanges.set(itemPath, { startLine: itemStartLine, endLine: itemEndLine, indent: seqIndent });
        lastEndLine = itemEndLine;
        continue;
      }

      // Multiline flow inside sequence item
      if (
        (afterDash.startsWith('[') && !afterDash.endsWith(']')) ||
        (afterDash.startsWith('{') && !afterDash.endsWith('}'))
      ) {
        const flow = parseMultilineFlow(afterDash, i, itemContentIndent);
        items.push(flow.value);
        blockRanges.set(itemPath, { startLine: itemStartLine, endLine: flow.endLine, indent: seqIndent });
        lastEndLine = flow.endLine;
        i = flow.nextIdx;
        continue;
      }

      // Simple scalar or single-line flow value
      items.push(parseScalar(afterDash));
      blockRanges.set(itemPath, { startLine: itemStartLine, endLine: itemStartLine, indent: seqIndent });
      lastEndLine = itemStartLine;
      i += 1;
    }

    return { value: items, nextIdx: i, endLine: lastEndLine };
  }

  function parseMapping(startIdx, mapIndent, path, targetObj = {}) {
    const obj = targetObj;
    let i = startIdx;
    let lastEndLine = meta[startIdx].lineNum;

    while (i < meta.length) {
      i = nextSignificant(i);
      if (i >= meta.length) break;
      const m = meta[i];
      if (m.indent < mapIndent) break;
      if (m.indent > mapIndent) {
        throw new YamlParseError(`Unexpected indentation (expected ${mapIndent}, got ${m.indent})`, m.lineNum);
      }
      if (isSequenceLine(m.trimmed)) break;

      const cleaned = stripInlineComment(m.trimmed);
      const colonIdx = findMappingColon(cleaned);
      if (colonIdx === -1) {
        throw new YamlParseError(`Expected mapping key: value, found "${m.trimmed}"`, m.lineNum);
      }

      const key = unquoteKey(cleaned.slice(0, colonIdx));
      const valText = cleaned.slice(colonIdx + 1).trim();
      const keyPath = joinPath(path, key);
      lineMap.set(keyPath, m.lineNum);

      if (valText === '') {
        const nextSig = nextSignificant(i + 1);
        if (nextSig < meta.length && meta[nextSig].indent > mapIndent) {
          const child = parseNode(nextSig, meta[nextSig].indent, keyPath);
          obj[key] = child.value;
          blockRanges.set(keyPath, { startLine: m.lineNum, endLine: child.endLine, indent: mapIndent });
          lastEndLine = child.endLine;
          i = child.nextIdx;
        } else if (
          nextSig < meta.length &&
          meta[nextSig].indent === mapIndent &&
          isSequenceLine(meta[nextSig].trimmed)
        ) {
          // YAML allows block sequence items at the same indent as the parent mapping key
          const child = parseSequence(nextSig, mapIndent, keyPath);
          obj[key] = child.value;
          blockRanges.set(keyPath, { startLine: m.lineNum, endLine: child.endLine, indent: mapIndent });
          lastEndLine = child.endLine;
          i = child.nextIdx;
        } else {
          obj[key] = null;
          blockRanges.set(keyPath, { startLine: m.lineNum, endLine: m.lineNum, indent: mapIndent });
          lastEndLine = m.lineNum;
          i += 1;
        }
        continue;
      }

      if (isBlockScalarHeader(valText)) {
        const block = parseBlockScalar(valText, mapIndent, i + 1);
        obj[key] = block.value;
        blockRanges.set(keyPath, { startLine: m.lineNum, endLine: block.endLine, indent: mapIndent });
        lastEndLine = block.endLine;
        i = block.nextIdx;
        continue;
      }

      if (
        (valText.startsWith('[') && !valText.endsWith(']')) ||
        (valText.startsWith('{') && !valText.endsWith('}'))
      ) {
        const flow = parseMultilineFlow(valText, i, mapIndent);
        obj[key] = flow.value;
        blockRanges.set(keyPath, { startLine: m.lineNum, endLine: flow.endLine, indent: mapIndent });
        lastEndLine = flow.endLine;
        i = flow.nextIdx;
        continue;
      }

      obj[key] = parseScalar(valText);
      blockRanges.set(keyPath, { startLine: m.lineNum, endLine: m.lineNum, indent: mapIndent });
      lastEndLine = m.lineNum;
      i += 1;
    }

    return { value: obj, nextIdx: i, endLine: lastEndLine };
  }

  const firstSig = nextSignificant(0);
  if (firstSig >= meta.length) {
    return { data: {}, lineMap, blockRanges, lines: rawLines };
  }

  const root = parseNode(firstSig, meta[firstSig].indent, '');
  return {
    data: root.value && typeof root.value === 'object' ? root.value : {},
    lineMap,
    blockRanges,
    lines: rawLines,
  };
}
