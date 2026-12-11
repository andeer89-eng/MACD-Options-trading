export type PineInputType = 'bool' | 'int' | 'float' | 'string';
export type PineInputValue = boolean | number | string;

export interface PineInputDefinition {
  id: string;
  varName: string;
  type: PineInputType;
  defaultValue: PineInputValue;
  title: string;
  group: string;
  tooltip?: string;
  minval?: number;
  maxval?: number;
  step?: number;
  options?: string[];
}

const INPUT_OVERRIDES_STORAGE_KEY = 'stageledger_pine_input_overrides_v1';

function splitTopLevelArgs(argsText: string): string[] {
  const args: string[] = [];
  let cur = '';
  let depthParen = 0;
  let depthBracket = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < argsText.length; i++) {
    const ch = argsText[i];
    const prev = argsText[i - 1];

    if (inSingle) {
      cur += ch;
      if (ch === "'" && prev !== '\\') inSingle = false;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '"' && prev !== '\\') inDouble = false;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      continue;
    }

    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);

    if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      if (cur.trim()) args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }

  if (cur.trim()) args.push(cur.trim());
  return args;
}

function unquotePineString(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'");
  }
  return null;
}

function resolveStringExpr(expr: string, stringConstants: Map<string, string>): string {
  const trimmed = expr.trim();
  const direct = unquotePineString(trimmed);
  if (direct !== null) return direct;
  if (stringConstants.has(trimmed)) {
    return stringConstants.get(trimmed)!;
  }
  // Handle simple string concatenations like "Foo " + str.tostring(...) -> keep quoted literals readable
  const parts = trimmed.split('+').map((p) => {
    const u = unquotePineString(p.trim());
    if (u !== null) return u;
    if (stringConstants.has(p.trim())) return stringConstants.get(p.trim())!;
    return '';
  });
  const joined = parts.join('').trim();
  return joined || trimmed;
}

function stripCommentsPreserveLines(source: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    const prev = source[i - 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '\n') out += '\n';
      if (prev === '*' && ch === '/') inBlockComment = false;
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'" && prev !== '\\') inSingle = false;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"' && prev !== '\\') inDouble = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function findMatchingParen(source: string, openIdx: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    const prev = source[i - 1];
    if (inSingle) {
      if (ch === "'" && prev !== '\\') inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && prev !== '\\') inDouble = false;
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
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseInputValue(type: PineInputType, rawExpr: string): PineInputValue | null {
  const clean = rawExpr.trim();
  if (type === 'bool') {
    if (clean === 'true') return true;
    if (clean === 'false') return false;
    return null;
  }
  if (type === 'int' || type === 'float') {
    const num = Number(clean.replace(/\s+/g, ''));
    if (!Number.isFinite(num)) return null;
    return type === 'int' ? Math.round(num) : num;
  }
  const str = unquotePineString(clean);
  return str;
}

function formatPineLiteral(type: PineInputType, val: PineInputValue): string | null {
  if (type === 'bool') {
    return val ? 'true' : 'false';
  }
  if (type === 'int') {
    const num = Number(val);
    return Number.isFinite(num) ? String(Math.round(num)) : null;
  }
  if (type === 'float') {
    const num = Number(val);
    if (!Number.isFinite(num)) return null;
    return Number.isInteger(num) ? `${num}.0` : String(num);
  }
  const str = String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${str}"`;
}

/**
 * Extracts configurable input.bool / input.int / input.float / input.string definitions
 * from any TradingView Pine Script v4/v5/v6 source so users can toggle features & tune parameters.
 */
export function parsePineInputs(rawCode: string): PineInputDefinition[] {
  if (!rawCode) return [];
  const cleaned = stripCommentsPreserveLines(rawCode);

  // Collect string constants like `g_flow = "Flow Engine"` so group/tooltip aliases resolve
  const stringConstants = new Map<string, string>();
  const strConstRegex = /^\s*(?:var\s+|string\s+)?([A-Za-z_]\w*)\s*=\s*("[^"\n]*"|'[^'\n]*')\s*$/gm;
  let cm: RegExpExecArray | null;
  while ((cm = strConstRegex.exec(cleaned)) !== null) {
    const parsed = unquotePineString(cm[2]);
    if (parsed !== null) {
      stringConstants.set(cm[1], parsed);
    }
  }

  const defs: PineInputDefinition[] = [];
  const seenVarNames = new Set<string>();
  const callRegex = /\b([A-Za-z_]\w*)\s*=\s*input\.(bool|int|float|string)\s*\(/g;
  let match: RegExpExecArray | null;

  while ((match = callRegex.exec(cleaned)) !== null) {
    const varName = match[1];
    const type = match[2] as PineInputType;
    if (seenVarNames.has(varName)) continue;

    const openParenIdx = cleaned.indexOf('(', match.index);
    if (openParenIdx < 0) continue;
    const closeParenIdx = findMatchingParen(cleaned, openParenIdx);
    if (closeParenIdx < 0) continue;

    const inner = cleaned.slice(openParenIdx + 1, closeParenIdx);
    const args = splitTopLevelArgs(inner);
    if (args.length === 0) continue;

    let defvalExpr: string | undefined;
    let titleExpr: string | undefined;
    let groupExpr: string | undefined;
    let tooltipExpr: string | undefined;
    let minExpr: string | undefined;
    let maxExpr: string | undefined;
    let stepExpr: string | undefined;
    let optionsExpr: string | undefined;

    const positional: string[] = [];
    for (const arg of args) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 0) {
        const key = arg.slice(0, eqIdx).trim();
        const val = arg.slice(eqIdx + 1).trim();
        if (key === 'defval') defvalExpr = val;
        else if (key === 'title') titleExpr = val;
        else if (key === 'group') groupExpr = val;
        else if (key === 'tooltip') tooltipExpr = val;
        else if (key === 'minval') minExpr = val;
        else if (key === 'maxval') maxExpr = val;
        else if (key === 'step') stepExpr = val;
        else if (key === 'options') optionsExpr = val;
        else positional.push(arg);
      } else {
        positional.push(arg);
      }
    }

    if (defvalExpr === undefined && positional.length >= 1) defvalExpr = positional[0];
    if (titleExpr === undefined && positional.length >= 2) titleExpr = positional[1];
    if (minExpr === undefined && positional.length >= 3 && (type === 'int' || type === 'float')) {
      minExpr = positional[2];
    }
    if (maxExpr === undefined && positional.length >= 4 && (type === 'int' || type === 'float')) {
      maxExpr = positional[3];
    }

    if (!defvalExpr) continue;
    const defaultValue = parseInputValue(type, defvalExpr);
    if (defaultValue === null) continue;

    const title = titleExpr ? resolveStringExpr(titleExpr, stringConstants) : varName;
    const group = groupExpr ? resolveStringExpr(groupExpr, stringConstants) : 'General';
    const tooltip = tooltipExpr ? resolveStringExpr(tooltipExpr, stringConstants) : undefined;
    const minval = minExpr && Number.isFinite(Number(minExpr)) ? Number(minExpr) : undefined;
    const maxval = maxExpr && Number.isFinite(Number(maxExpr)) ? Number(maxExpr) : undefined;
    const step = stepExpr && Number.isFinite(Number(stepExpr)) ? Number(stepExpr) : undefined;

    let options: string[] | undefined;
    if (optionsExpr && optionsExpr.startsWith('[') && optionsExpr.endsWith(']')) {
      const items = splitTopLevelArgs(optionsExpr.slice(1, -1))
        .map((s) => unquotePineString(s))
        .filter((s): s is string => s !== null);
      if (items.length > 0) options = items;
    }

    seenVarNames.add(varName);
    defs.push({
      id: varName,
      varName,
      type,
      defaultValue,
      title,
      group,
      tooltip,
      minval,
      maxval,
      step,
      options,
    });
  }

  return defs;
}

/**
 * Applies user overrides safely onto executable Pine Script input declarations while keeping
 * comments and string literals intact.
 */
export function applyPineInputOverrides(
  rawCode: string,
  overrides?: Record<string, PineInputValue> | null
): string {
  if (!rawCode || !overrides || Object.keys(overrides).length === 0) return rawCode;

  let result = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  const isIdentStart = (ch: string) => /[A-Za-z_]/.test(ch);
  const isIdentChar = (ch: string) => /[A-Za-z0-9_]/.test(ch);

  while (i < rawCode.length) {
    const ch = rawCode[i];
    const next = rawCode[i + 1];
    const prev = rawCode[i - 1];

    if (inLineComment) {
      result += ch;
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      result += ch;
      if (prev === '*' && ch === '/') inBlockComment = false;
      i++;
      continue;
    }
    if (inSingle) {
      result += ch;
      if (ch === "'" && prev !== '\\') inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      result += ch;
      if (ch === '"' && prev !== '\\') inDouble = false;
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      result += '//';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      result += '/*';
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      result += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      result += ch;
      i++;
      continue;
    }

    if (isIdentStart(ch) && (i === 0 || !isIdentChar(prev || ''))) {
      const slice = rawCode.slice(i);
      const m = /^([A-Za-z_]\w*)(\s*=\s*input\.(bool|int|float|string)\s*\()/.exec(slice);
      if (m) {
        const varName = m[1];
        const prefix = m[0];
        const type = m[3] as PineInputType;
        if (Object.prototype.hasOwnProperty.call(overrides, varName)) {
          const overrideVal = overrides[varName];
          const formatted = formatPineLiteral(type, overrideVal);
          const openIdx = i + prefix.length - 1;
          const closeIdx = findMatchingParen(rawCode, openIdx);
          if (formatted !== null && closeIdx > openIdx) {
            const inner = rawCode.slice(openIdx + 1, closeIdx);
            const args = splitTopLevelArgs(inner);
            if (args.length > 0) {
              const defIdx = args.findIndex((a) => /^defval\s*=/.test(a));
              if (defIdx >= 0) {
                args[defIdx] = `defval = ${formatted}`;
              } else {
                args[0] = formatted;
              }
              result += `${varName}${m[2]}${args.join(', ')})`;
              i = closeIdx + 1;
              continue;
            }
          }
        }
      }
    }

    result += ch;
    i++;
  }

  return result;
}

export type PineInputOverridesByIndicator = Record<string, Record<string, PineInputValue>>;

export function loadPineInputOverrides(): PineInputOverridesByIndicator {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(INPUT_OVERRIDES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PineInputOverridesByIndicator;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

export function savePineInputOverrides(next: PineInputOverridesByIndicator): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(INPUT_OVERRIDES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}
