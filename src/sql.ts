// Pure helpers: no vscode or driver imports, so `node --test` can run them directly.

import { ConnectionActionError } from './connection-error.ts';

export type Dialect = 'mysql' | 'mariadb' | 'postgres';
/** `next` starts after the delimiter, and `codeStart` skips leading whitespace and non-executable comments. */
export interface Statement { text: string; start: number; end: number; next: number; delimiter: string; codeStart: number }
export interface EditTarget {
  schema: string; table: string; columns: string[]; pk: string[];
  /** The original result includes every verifiable table column. */
  canDelete?: true;
  /** PostgreSQL relation identity from the result's RowDescription. */
  tableOid?: number;
  /** PostgreSQL attribute numbers in displayed column order. */
  columnIds?: number[];
  /** The catalog row version observed on the original SQL session before and after the SELECT. */
  postgresTableVersion?: string;
  /** Physical InnoDB table identifier observed while the result's table was locked. */
  mysqlTableId?: string;
  mysqlColumnSignatures?: string[];
  mysqlSchemaProbe?: string;
  /** Remote or production MySQL/MariaDB results require the original table proof and trigger visibility. */
  mysqlGridProof?: true;
  /** Columns whose fractional seconds are compared without trailing zeros, which a re-read drops. */
  fraction?: boolean[];
  /** The original fixed offset for projected MySQL/MariaDB TIMESTAMP columns. */
  timestampOffset?: string;
  /** Projected TIMESTAMP values must be checked in a time zone with an unambiguous offset. */
  timestamp?: true;
}
/** Pending grid edits, keyed by row index then column index. Comes from the webview, so it is validated. */
export interface Changes {
  updates: Record<string, Record<string, string | null>>;
  inserts: Record<string, string | null>[];
  deletes: number[];
}
/** `check` re-reads and locks the row; the edit runs only if it still holds exactly `row`. */
export interface Edit { sql: string; params: unknown[]; delete?: true; check?: { sql: string; params: unknown[]; row: unknown[] } }
export const incompleteDeleteProjection = 'Deleting rows requires every column of one verified table.';

// PostgreSQL reads every non-ASCII character as an identifier character, in a dollar-quote tag too.
const DOLLAR = /\$([A-Za-z_\u0080-￿][\w\u0080-￿]*)?\$/y;
const WORD = /[A-Za-z_][\w$]*/y;
const NEXT_WORD = /\s*([A-Za-z_][\w$]*)/y;
const POSTGRES_QUOTE_GAP = /(?:[ \t\f\r\n]|--[^\r\n]*)*/y;
const lineComment = (sql: string, i: number, my: boolean) => (sql[i] === '#' && my) ||
  (sql.startsWith('--', i) && (!my || /^[\x00-\x20\x7f]?$/.test(sql[i + 2] ?? '')));
type QuoteMode = 'backslash' | 'singleBackslash' | 'literalBackslash';
const defaultQuoteMode = (dialect: Dialect): QuoteMode => dialect === 'postgres' ? 'literalBackslash' : 'backslash';

export interface QueryMarker { start: number; end: number; token?: string }
export interface QueryMarkerScan { markers: QueryMarker[]; ambiguous: boolean; canAppend: boolean }

// Match physical SQL lines. The last non-blank in the token keeps long runs of trailing blanks linear.
const QUERY_MARKER = /(?:^|(?<=\n))[ \t]*-- (?:SQL|Database) Workbench bound query(?:[ \t]+([^ \t\r\n](?:[^\r\n]*[^ \t\r\n])?))?[ \t]*(?=\r?\n|$)/gu;

// A stored program, whose BEGIN ... END body holds semicolons that belong to the definition.
function mysqlRoutine(prefix: string, dialect: Dialect, quoteMode: QuoteMode): boolean {
  const { tokens } = lexSql(prefix, dialect, quoteMode);
  const word = (i: number) => tokens[i]?.kind === 'word' ? tokens[i].lower : '';
  const symbol = (i: number, value: string) => tokens[i]?.kind === 'symbol' && tokens[i].text === value;
  const create = word(0) === 'create';
  if (!create && word(0) !== 'alter') return false;
  let i = create && word(1) === 'or' && word(2) === 'replace' ? 3 : 1;
  // The account can span several tokens (an IP host lexes as numbers), so look for the routine keyword after it.
  if (word(i) === 'definer' && symbol(i + 1, '=')) while (i < tokens.length && !['procedure', 'function', 'trigger', 'event', 'aggregate'].includes(word(i))) i++;
  if (create && word(i) === 'aggregate') i++;
  return create ? ['procedure', 'function', 'trigger', 'event'].includes(word(i)) : word(i) === 'event';
}

export function splitStatements(sql: string, dialect: Dialect): Statement[] {
  return splitWithQuoteMode(sql, dialect, defaultQuoteMode(dialect));
}

function quoteModes(sql: string, dialect: Dialect): QuoteMode[] {
  if (!/\\['"]/.test(sql)) return [defaultQuoteMode(dialect)];
  return dialect === 'postgres' ? ['literalBackslash', 'backslash'] : ['backslash', 'literalBackslash', 'singleBackslash'];
}

function sameBoundary(a: Statement, b: Statement | undefined) {
  return !!b && a.start === b.start && a.end === b.end && a.next === b.next &&
    a.delimiter === b.delimiter && a.codeStart === b.codeStart;
}

/** A statement in a batch may change the server's quote mode before the next statement. */
export function splitForExecution(sql: string, dialect: Dialect): { statements: Statement[]; ambiguousAt?: number } {
  const statements = splitStatements(sql, dialect);
  const brackets = dialect !== 'postgres' && sql.includes('[');
  let ambiguousAt: number | undefined;
  const compare = (other: Statement[]) => {
    const length = Math.min(ambiguousAt ?? Infinity, Math.max(statements.length, other.length));
    for (let i = 0; i < length; i++) {
      if (!statements[i] || !sameBoundary(statements[i], other[i])) { ambiguousAt = i; break; }
    }
  };
  for (const mode of quoteModes(sql, dialect)) {
    if (mode !== defaultQuoteMode(dialect)) compare(splitWithQuoteMode(sql, dialect, mode));
    // A MariaDB server can also be saved under a MySQL profile.
    if (brackets) compare(splitWithQuoteMode(sql, dialect, mode, true));
    if (ambiguousAt === 0) break;
  }
  return { statements, ambiguousAt };
}

/** Check the full document: a fragment cut from a bracketed name can look unambiguous on its own. */
export function isCompleteStatementSelection(sql: string, dialect: Dialect, start: number, end: number): boolean {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > sql.length) return false;
  if (dialect === 'postgres' || !sql.includes('[')) return true;
  const overlaps = (s: Statement) => start < s.end && end > s.codeStart;
  const complete = (s: Statement) => start <= s.codeStart && end >= s.end;
  for (const mode of quoteModes(sql, dialect)) {
    const ordinary = splitWithQuoteMode(sql, dialect, mode).filter(overlaps);
    const bracketed = splitWithQuoteMode(sql, dialect, mode, true).filter(overlaps);
    if (ordinary.length === bracketed.length && ordinary.every((s, i) => sameBoundary(s, bracketed[i]))) continue;
    if ((ordinary.length !== 1 && bracketed.length !== 1) || !ordinary.every(complete) || !bracketed.every(complete)) return false;
  }
  return true;
}

// shortcut: block keywords are counted, not parsed. An unquoted identifier named `begin` or `end` inside a routine body
// miscounts and splits the routine; uncertainSplit makes Run Statement refuse after any stored program or block that is
// not wrapped in DELIMITER. Upgrade to a parser if that refusal gets in the way often.
function splitWithQuoteMode(sql: string, dialect: Dialect, quoteMode: QuoteMode, bracketNames = false): Statement[] {
  const my = dialect === 'mysql' || dialect === 'mariadb', n = sql.length, out: Statement[] = [];
  let i = 0, start = 0;
  let codeStart: number | undefined;
  let delimiter = ';', depth = 0, parentheses = 0, prev = '';
  let routine: boolean | undefined;
  const push = (end: number, next: number) => {
    if (codeStart !== undefined) {
      const raw = sql.slice(start, end), text = raw.trim(), from = start + raw.length - raw.trimStart().length;
      out.push({ text, start: from, end: from + text.length, next, delimiter, codeStart });
    }
    start = next;
    codeStart = undefined;
    depth = 0;
    parentheses = 0;
    prev = '';
    routine = undefined;
  };
  const nextWord = (at: number) => {
    // Comments can sit between BEGIN and NOT ATOMIC or ATOMIC.
    while (true) {
      while (/\s/.test(sql[at] ?? '')) at++;
      const e = bracketNames && sql[at] === '[' ? bracketNameEnd(sql, at) : skip(sql, at, dialect, quoteMode);
      if (e < 0 || !/^(--|#|\/\*)/.test(sql.slice(at, at + 2))) break;
      at = e;
    }
    NEXT_WORD.lastIndex = at;
    return NEXT_WORD.exec(sql)?.[1].toLowerCase();
  };
  // Walk back over the blank run only: rescanning the whole line at each statement start made long lines quadratic.
  const lineBlankBefore = (at: number) => {
    while (at > 0 && sql[at - 1] !== '\n' && /\s/.test(sql[at - 1])) at--;
    return !at || sql[at - 1] === '\n';
  };
  while (i < n) {
    const c = sql[i];
    if (sql.startsWith(delimiter, i) && ((!depth && !parentheses) || delimiter !== ';')) {
      push(i, i + delimiter.length);
      i = start;
      continue;
    }
    // The mysql client's DELIMITER command, alone on its line, changes what ends a statement.
    if (my && codeStart === undefined && /^delimiter[ \t]/i.test(sql.slice(i, i + 10)) && lineBlankBefore(i)) {
      const e = sql.indexOf('\n', i), lineEnd = e < 0 ? n : e;
      const next = /^delimiter[ \t]+(\S+)/i.exec(sql.slice(i, lineEnd))?.[1];
      if (next) {
        delimiter = next;
        push(i, lineEnd);
        i = lineEnd;
        continue;
      }
    }
    const e = bracketNames && c === '[' ? bracketNameEnd(sql, i) : skip(sql, i, dialect, quoteMode);
    if (e >= 0) {
      // Strings are code, and so is a versioned comment, which MySQL runs as a statement; other comments are not.
      if ((c !== '-' && c !== '#' && c !== '/') || (my && c === '/' && (sql[i + 2] === '!' || sql.startsWith('M!', i + 2)))) {
        codeStart ??= i;
      }
      i = e;
      continue;
    }
    // PostgreSQL rule actions can contain semicolons inside their enclosing parentheses.
    if (!my && c === '(') parentheses++;
    if (!my && c === ')' && parentheses) parentheses--;
    if (/[A-Za-z_]/.test(c) && !/[\w$.]/.test(sql[i - 1] ?? '')) {
      WORD.lastIndex = i;
      let word = WORD.exec(sql)![0];
      // A custom delimiter ends the statement even inside a word, as in `END$$`.
      if (delimiter !== ';' && word.includes(delimiter)) word = word.slice(0, word.indexOf(delimiter));
      const w = word.toLowerCase();
      if (prev !== 'as') {
        // MySQL: a routine body or MariaDB's BEGIN NOT ATOMIC. PostgreSQL: a BEGIN ATOMIC function body.
        if (w === 'begin' && (depth || (my
          ? (routine ??= mysqlRoutine(sql.slice(start, i), dialect, quoteMode)) || (codeStart === undefined && nextWord(i + 5) === 'not')
          : nextWord(i + 5) === 'atomic'))) depth++;
        else if (depth && w === 'case' && prev !== 'end') depth++;
        else if (depth && w === 'end' && !(my && /^(if|loop|while|repeat|for)$/.test(nextWord(i + 3) ?? ''))) depth--;
      }
      prev = w;
      codeStart ??= i;
      i += word.length;
      continue;
    }
    if (!/\s/.test(c)) codeStart ??= i;
    i++;
  }
  push(n, n);
  return out;
}

function quoteEscapes(quote: string, postgresPrefix: string | undefined, postgres: boolean, mode: QuoteMode): boolean {
  if (postgres) return quote === "'" && (postgresPrefix === 'e' || (!postgresPrefix && mode === 'backslash'));
  return quote !== '`' && (mode === 'backslash' || (mode === 'singleBackslash' && quote === "'"));
}

function postgresQuotePrefix(sql: string, i: number): string | undefined {
  return /(?:^|[^\w$\u0080-￿])([ebx]|u&)$/i.exec(sql.slice(Math.max(0, i - 3), i))?.[1].toLowerCase();
}

/** End of the comment, string or quoted name that starts at `i`, or -1 if none starts there. */
function skip(sql: string, i: number, dialect: Dialect, quoteMode: QuoteMode = defaultQuoteMode(dialect), unclosedEnd = sql.length): number {
  const my = dialect !== 'postgres', c = sql[i], n = sql.length;
  if (lineComment(sql, i, my)) {
    const e = sql.indexOf('\n', i);
    return e < 0 ? n : e;
  }
  if (c === '/' && sql[i + 1] === '*') {
    if (my) {
      const e = sql.indexOf('*/', i + 2);
      return e < 0 ? unclosedEnd : e + 2;
    }
    // PostgreSQL block comments nest, so a commented-out block can hold /* ... */ comments of its own.
    let depth = 0;
    while (i < n) {
      if (sql.startsWith('/*', i)) { depth++; i += 2; }
      else if (sql.startsWith('*/', i)) { i += 2; if (!--depth) return i; }
      else i++;
    }
    return unclosedEnd;
  }
  if (c === "'" || c === '"' || (my && c === '`')) {
    const pgString = !my && c === "'";
    const prefix = pgString ? postgresQuotePrefix(sql, i) : undefined;
    const escapes = quoteEscapes(c, prefix, !my, quoteMode);
    for (let j = i + 1; j < n; j++) {
      if (escapes && sql[j] === '\\') { j++; continue; }
      if (sql[j] !== c) continue;
      if (sql[j + 1] === c && prefix !== 'b' && prefix !== 'x') { j++; continue; }
      // A PostgreSQL line continuation inherits the first string's quoting rules, including explicit E strings.
      if (pgString && /[ \t\f\r\n-]/.test(sql[j + 1] ?? '')) {
        POSTGRES_QUOTE_GAP.lastIndex = j + 1;
        const gap = POSTGRES_QUOTE_GAP.exec(sql)![0];
        if (sql[POSTGRES_QUOTE_GAP.lastIndex] === c && /[\r\n]/.test(gap)) { j = POSTGRES_QUOTE_GAP.lastIndex; continue; }
      }
      return j + 1;
    }
    return unclosedEnd;
  }
  if (!my && c === '$' && !/[\w$\u0080-￿]/.test(sql[i - 1] ?? '')) {
    DOLLAR.lastIndex = i;
    const tag = DOLLAR.exec(sql)?.[0];
    if (tag) {
      const e = sql.indexOf(tag, i + tag.length);
      return e < 0 ? unclosedEnd : e + tag.length;
    }
  }
  return -1;
}

export function sameQueryMarkers(a: QueryMarker[], b: QueryMarker[]): boolean {
  // Both scans refer to the same document snapshot.
  return a.length === b.length && a.every((marker, i) => marker.start === b[i].start);
}

// MariaDB's MSSQL mode quotes an identifier with brackets and doubles a closing bracket inside it.
function bracketNameEnd(sql: string, start: number): number {
  for (let i = start + 1; i < sql.length; i++) {
    if (sql[i] !== ']') continue;
    if (sql[i + 1] !== ']') return i + 1;
    i++;
  }
  return sql.length + 1;
}

function markersForMode(sql: string, dialect: Dialect, mode: QuoteMode, candidates: QueryMarker[], forInsertion: boolean, bracketNames = false): QueryMarkerScan {
  const markers: QueryMarker[] = [];
  let next = 0;
  for (let i = 0; i < sql.length && (forInsertion || next < candidates.length);) {
    const candidate = candidates[next];
    if (candidate?.start === i) {
      markers.push(candidate);
      next++;
      i = candidate.end;
      continue;
    }
    const end = bracketNames && sql[i] === '[' ? bracketNameEnd(sql, i) : skip(sql, i, dialect, mode, sql.length + 1);
    if (end > sql.length) return { markers, ambiguous: next < candidates.length, canAppend: false };
    if (end < 0) { i++; continue; }
    while (next < candidates.length && candidates[next].start < end) next++;
    i = end;
  }
  return { markers, ambiguous: false, canAppend: forInsertion };
}

/** Only recognize markers outside quoted text in every applicable SQL mode. */
export function queryMarkerScan(sql: string, dialect?: Dialect, forInsertion = false): QueryMarkerScan {
  // Most documents have no binding marker. Avoid the regexp iterator and its
  // temporary array in that common path; callers may invoke this while checking
  // each statement in a large document.
  if (!forInsertion && !sql.includes('-- SQL Workbench bound query') && !sql.includes('-- Database Workbench bound query')) {
    return { markers: [], ambiguous: false, canAppend: false };
  }
  const candidates = Array.from(sql.matchAll(QUERY_MARKER), m => ({ start: m.index, end: m.index + m[0].length, token: m[1] }));
  if (!candidates.length && !forInsertion) return { markers: [], ambiguous: false, canAppend: false };
  const dialects = dialect ? [dialect] : (['mysql', 'postgres'] as const);
  const hasEscapedQuote = /\\['"]/.test(sql);
  const scans = dialects.flatMap(d => {
    const modes: QuoteMode[] = [defaultQuoteMode(d)];
    if (hasEscapedQuote) {
      if (d === 'postgres') modes.push('backslash');
      else modes.push('literalBackslash', 'singleBackslash');
    }
    const scans = modes.map(mode => markersForMode(sql, d, mode, candidates, forInsertion));
    if (d !== 'postgres' && sql.includes('[')) {
      for (const mode of modes) scans.push(markersForMode(sql, d, mode, candidates, forInsertion, true));
    }
    return scans;
  });
  const markers = scans[0].markers;
  if (scans.some(s => s.ambiguous || !sameQueryMarkers(s.markers, markers))) return { markers: [], ambiguous: true, canAppend: false };
  return { markers, ambiguous: false, canAppend: scans.every(s => s.canAppend) };
}

/** `sql` with comments, strings and quoted names blanked out. */
function code(sql: string, dialect: Dialect): string {
  let out = '';
  for (let i = 0; i < sql.length;) {
    const e = skip(sql, i, dialect);
    if (e >= 0) {
      out += ' ';
      i = e;
      continue;
    }
    out += sql[i++];
  }
  return out;
}

/** The statement the cursor is in, from its leading comments to just past its delimiter, or later on that line past only
 * blanks or a comment. Anywhere else, such as a blank line between or after statements, none: Run Statement must not guess. */
export function statementAt(stmts: Statement[], offset: number, sql: string, dialect: Dialect = 'mysql'): Statement | undefined {
  const lineEnd = sql.indexOf('\n', offset);
  // A blank line is in a statement only within its text: `start` can be the previous statement's same-line comment, and a
  // final statement without a delimiter has `next` at the end of the file.
  const blank = !/\S/.test(sql.slice(sql.lastIndexOf('\n', offset - 1) + 1, lineEnd < 0 ? undefined : lineEnd));
  const i = stmts.findLastIndex(s => s.end < offset), s = stmts[i], next = stmts[i + 1];
  // The next statement's range starts at its leading comments; it starts for the cursor at its first code.
  const nextCode = next?.codeStart ?? Infinity;
  if (s && offset < nextCode && (offset <= s.next ? !blank : /^[^\S\n]*$/.test(code(sql.slice(s.next, offset), dialect)))) return s;
  return stmts.find((s, i) => s.start <= offset && offset <= s.next && offset < (stmts[i + 1]?.start ?? Infinity) &&
    (!blank || (s.codeStart <= offset && offset <= s.end)));
}

/**
 * Whether Run Statement cannot trust the split up to `stmts[index]`: an earlier statement in the same run of `;`-ended
 * statements starts a stored program or compound block. Block keywords are counted, not parsed, so a later piece could
 * be a statement from inside its body, or a bare PostgreSQL END that commits. The piece that starts the block is safe
 * to run: cut short, it is a syntax error.
 */
export function uncertainSplit(stmts: Statement[], index: number, dialect: Dialect): boolean {
  if (stmts[index]?.delimiter !== ';') return false;
  for (let j = index - 1; j >= 0 && stmts[j].delimiter === ';'; j--) if (opensBlock(stmts[j].text, dialect)) return true;
  return false;
}

function opensBlock(text: string, dialect: Dialect): boolean {
  const { tokens, executable } = lexSql(text, dialect);
  const word = (i: number) => tokens[i]?.kind === 'word' ? tokens[i].lower : '';
  if (dialect === 'postgres') return tokens.some((_, i) => word(i) === 'begin' && word(i + 1) === 'atomic');
  if (executable) return true; // An executable comment can hold any of it.
  const s = identifier(tokens[0]) && isSymbol(tokens[1], ':') ? 2 : 0; // a label
  // MariaDB compound statements, and Oracle-mode blocks; a transaction's BEGIN [WORK] opens nothing.
  if (word(s) === 'begin') return tokens.length > s + 1 && word(s + 1) !== 'work';
  if (['if', 'case', 'loop', 'while', 'repeat', 'for', 'declare'].includes(word(s))) return true;
  const kinds = ['procedure', 'function', 'trigger', 'event', 'package'];
  let k = word(1) === 'or' && word(2) === 'replace' ? 3 : 1;
  if (word(k) === 'definer') while (k < tokens.length && ![...kinds, 'aggregate', 'view'].includes(word(k))) k++;
  if (word(k) === 'aggregate') k++;
  return ['create', 'alter'].includes(word(0)) && kinds.includes(word(k));
}

const LEADING = /^(\s|--[^\n]*(\n|$)|#[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*/;

export function triggerSqlPreview(sql: string): string {
  // Splitting re-lexes the statement at each `begin`, so a long body from the server could stall the extension host.
  if (sql.length > 16_384) return sql;
  const statement = sql.replace(LEADING, '');
  const open = /^BEGIN\b[ \t]*(?:\r\n?|\n)?/i.exec(statement);
  if (!open) return sql;

  const body = statement.slice(open[0].length);
  const last = splitStatements(body, 'mysql').at(-1);
  if (!last) return sql;
  const closing = last.text.replace(LEADING, '');
  if (!/^END\b/i.test(closing) || closing.slice(3).replace(LEADING, '')) return sql;

  const prefix = sql.slice(0, sql.length - statement.length).trimStart();
  const end = last.end - closing.length;
  const suffix = body.slice(end + 3).replace(/^\s*;/, '');
  return (prefix + body.slice(0, end) + suffix).trimEnd();
}

type SqlToken = { kind: 'word' | 'quoted' | 'number' | 'literal' | 'symbol'; text: string; lower: string };
type LexedSql = { tokens: SqlToken[]; uncertain: boolean; executable: boolean };

const identifier = (t: SqlToken | undefined): boolean => t?.kind === 'word' || t?.kind === 'quoted';
const lower = (t: SqlToken | undefined) => t?.lower ?? '';
const isSymbol = (t: SqlToken | undefined, value: string) => t?.kind === 'symbol' && t.text === value;

/** A small safety lexer; malformed or unterminated input is marked uncertain. */
function lexSql(sql: string, dialect: Dialect, quoteMode: QuoteMode = defaultQuoteMode(dialect)): LexedSql {
  const tokens: SqlToken[] = [];
  const my = dialect !== 'postgres';
  let uncertain = false, executable = false;
  const push = (kind: SqlToken['kind'], text: string) => tokens.push({ kind, text, lower: text.toLowerCase() });
  const quotedEnd = (i: number, quote: string, backslash: boolean) => {
    for (let j = i + 1; j < sql.length; j++) {
      if (sql[j] === '\\') {
        // MySQL's NO_BACKSLASH_ESCAPES and PostgreSQL's standard_conforming_strings are
        // connection settings; do not guess which mode the query will use.
        uncertain = true;
        if (backslash) { j++; continue; }
      }
      if (sql[j] !== quote) continue;
      if (sql[j + 1] === quote) { j++; continue; }
      return j + 1;
    }
    uncertain = true;
    return sql.length;
  };
  const blockEnd = (i: number) => {
    if (my) {
      for (let j = i + 2; j < sql.length; j++) {
        if (sql.startsWith('/*', j)) uncertain = true;
        if (sql.startsWith('*/', j)) return j + 2;
      }
      uncertain = true;
      return sql.length;
    }
    let depth = 0;
    for (let j = i; j < sql.length;) {
      if (sql.startsWith('/*', j)) { depth++; j += 2; }
      else if (sql.startsWith('*/', j)) { j += 2; if (!--depth) return j; }
      else j++;
    }
    uncertain = true;
    return sql.length;
  };
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    if (lineComment(sql, i, my)) {
      const e = sql.indexOf('\n', i);
      const lineEnd = e < 0 ? sql.length : e;
      // Search only this comment line. Looking for CR from `i` to EOF on each
      // comment made CR-free files quadratic when lexing many comments.
      for (let cr = i; cr < lineEnd; cr++) {
        if (sql[cr] === '\r') { if (sql[cr + 1] !== '\n') uncertain = true; break; }
      }
      if (my && c === '-' && /^[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]$/.test(sql[i + 2] ?? '')) uncertain = true;
      i = lineEnd;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      // A MariaDB server can be saved as MySQL, so /*M! counts on both.
      if (sql[i + 2] === '!' || (my && sql.startsWith('M!', i + 2))) executable = true;
      if (sql[i + 2] === '+') uncertain = true; // Optimizer hints can change server settings for this statement.
      i = blockEnd(i);
      continue;
    }
    if (c === "'" || (c === '"' && my)) {
      const e = quotedEnd(i, c, quoteEscapes(c, my ? undefined : postgresQuotePrefix(sql, i), !my, quoteMode));
      push('literal', sql.slice(i, e));
      i = e;
      continue;
    }
    if (c === '"' || (c === '`' && my)) {
      const e = quotedEnd(i, c, false);
      push('quoted', sql.slice(i + 1, Math.max(i + 1, e - 1)));
      i = e;
      continue;
    }
    if (!my && c === '$' && !/[\w$\u0080-￿]/.test(sql[i - 1] ?? '')) {
      DOLLAR.lastIndex = i;
      const tag = DOLLAR.exec(sql)?.[0];
      if (tag) {
        // The driver sends a lone surrogate as U+FFFD, so tags that differ only there can close each other on the server.
        if (/[\p{Cs}\uFFFD]/u.test(tag)) uncertain = true;
        const e = sql.indexOf(tag, i + tag.length);
        if (e < 0) { uncertain = true; push('literal', sql.slice(i)); i = sql.length; }
        else { push('literal', sql.slice(i, e + tag.length)); i = e + tag.length; }
        continue;
      }
    }
    // The servers may read non-ASCII characters as part of an identifier, even when JavaScript sees whitespace.
    if (/[^\t\n\r\x20-\x7e]/.test(c)) uncertain = true;
    if (/\s/.test(c)) { i++; continue; }
    if (/[A-Za-z_]/.test(c) || (c === '$' && /[A-Za-z_]/.test(sql[i + 1] ?? ''))) {
      const m = /^[A-Za-z_$][\w$]*/.exec(sql.slice(i))!;
      push('word', m[0]);
      i += m[0].length;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(sql.slice(i));
      if (m) { push('number', m[0]); i += m[0].length; continue; }
    }
    // MariaDB's MSSQL mode quotes a name in brackets (see bracketNameEnd), where a quote or comment opener is just a character.
    if (my && c === '[') uncertain = true;
    push('symbol', c);
    i++;
  }
  return { tokens, uncertain, executable };
}

function cteBody(tokens: SqlToken[], at: number): boolean {
  if (lower(tokens[0]) !== 'with' || lower(tokens[at - 1]) !== 'as' || !identifier(tokens[at - 2])) return false;
  // A CTE name is unqualified and its AS is before the main SELECT. This is the only
  // parenthesized query we permit while classifying a read-only WITH statement.
  let depth = 0;
  for (const token of tokens.slice(0, at)) {
    if (!depth && lower(token) === 'select') return false;
    if (token.text === '(') depth++;
    else if (token.text === ')') depth--;
  }
  return depth === 0;
}

/** Any function-like or otherwise uncertain parenthesized expression requires confirmation. */
function hasUnknownFunctionCall(tokens: SqlToken[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text !== '(') continue;
    if (cteBody(tokens, i)) continue;
    return true;
  }
  return false;
}

function hasLockingClause(tokens: SqlToken[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (lower(tokens[i]) === 'for' || (lower(tokens[i]) === 'lock' && lower(tokens[i + 1]) === 'in')) return true;
  }
  return false;
}

function hasMultipleStatements(tokens: SqlToken[]): boolean {
  return tokens.some((t, i) => t.kind === 'symbol' && t.text === ';' && i < tokens.length - 1);
}

const dataChange = new Set(['insert', 'update', 'delete', 'merge']);
const mysqlWrite = new Set([...dataChange, 'replace']);

// MariaDB's SET STATEMENT var = value [, ...] FOR <statement> runs <statement>.
function setStatementBody(tokens: SqlToken[]): SqlToken[] {
  if (lower(tokens[0]) !== 'set' || lower(tokens[1]) !== 'statement') return tokens;
  let depth = 0;
  for (let i = 2; i < tokens.length; i++) {
    if (isSymbol(tokens[i], '(')) depth++;
    else if (isSymbol(tokens[i], ')')) depth--;
    else if (!depth && lower(tokens[i]) === 'for') return setStatementBody(tokens.slice(i + 1));
  }
  return tokens;
}

// The statement the server runs: SET STATEMENT's body, or the DML under ANALYZE or EXPLAIN ANALYZE [FORMAT = x]. ANALYZE TABLE is unchanged.
function innerStatement(tokens: SqlToken[]): SqlToken[] {
  tokens = setStatementBody(tokens);
  let i = lower(tokens[0]) === 'analyze' ? 1 : lower(tokens[0]) === 'explain' && ['analyze', 'analyse'].includes(lower(tokens[1])) ? 2 : 0;
  if (i && lower(tokens[i]) === 'format' && isSymbol(tokens[i + 1], '=')) i += 3;
  return i && ['select', 'with', 'insert', 'replace', 'update', 'delete'].includes(lower(tokens[i])) ? tokens.slice(i) : tokens;
}

/** A failed MySQL-family statement can leave nontransactional changes, including through a view or function. */
export function mayWriteNontransactionally(sql: string, dialect: Dialect): boolean {
  if (dialect === 'postgres') return false;
  const lexed = lexSql(sql, dialect);
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(lexed.tokens)) return true;
  const tokens = innerStatement(lexed.tokens);
  const first = tokens[0];
  if (isSymbol(first, '(')) return true; // Parenthesized query expression.
  if (first?.kind !== 'word') return false;
  // WITH can introduce either a write or a view read. Use the same conservative rule as the production prompt.
  if (['select', 'with', 'table', 'values', 'show'].includes(first.lower)) {
    return !isInspection(lexed, dialect);
  }
  return mysqlWrite.has(first.lower) || first.lower === 'load' && ['data', 'xml'].includes(lower(tokens[1]));
}

/** Whether closing the session cannot stop this statement from committing: with autocommit on, the server finishes a write
 * whose client has gone. An open transaction prevents that. SQL inside a leading versioned comment runs, so it counts too. */
export function mysqlAutocommitWrite(sql: string, dialect: Dialect): boolean {
  if (dialect === 'postgres') return false;
  let start = 0;
  for (let m; (m = /^(?:\s+|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*M?!\d*|\/\*[\s\S]*?\*\/)/.exec(sql.slice(start)));) start += m[0].length;
  const tokens = innerStatement(lexSql(sql.slice(start), dialect).tokens);
  const first = lower(tokens[0]);
  return tokens[0]?.kind === 'word' && (mysqlWrite.has(first) || first === 'load' && ['data', 'xml'].includes(lower(tokens[1])) ||
    // REPLACE() and INSERT() are also functions, and FOR UPDATE ends a locking read.
    first === 'with' && tokens.some((t, i) => t.kind === 'word' && mysqlWrite.has(t.lower) && !isSymbol(tokens[i + 1], '(') && lower(tokens[i - 1]) !== 'for'));
}

/** Statements that run a routine, prepared SQL or a compound block, whose effects are not visible in their own text. */
export const partialEffectsStatement = (sql: string) => /^\s*(call|do|begin|if|case|loop|while|repeat|for|declare|execute|exec)\b/i.test(
  sql.replace(/^(\s|--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)*/, ''));

/** Diagnostic reads and standalone rollback remain available during recovery. */
export function mysqlRecoveryStatement(sql: string, dialect: Dialect): 'rollback' | 'diagnostics' | undefined {
  if (dialect === 'postgres') return;
  const { tokens, uncertain, executable } = lexSql(sql, dialect);
  if (uncertain || executable || hasMultipleStatements(tokens) || tokens[0]?.kind !== 'word') return;
  if (tokens[0].lower === 'rollback') return 'rollback';
  if (tokens[0].lower === 'show' && tokens[1]?.kind === 'word' && ['warnings', 'errors'].includes(tokens[1].lower)) return 'diagnostics';
}

function selectShape({ tokens, executable, uncertain }: LexedSql): boolean {
  if (uncertain || executable || hasMultipleStatements(tokens) || tokens[0]?.kind !== 'word') return false;
  if (tokens.some(t => t.kind === 'word' && t.lower === 'into')) return false;
  return tokens[0].lower === 'select' || (tokens[0].lower === 'with' &&
    !tokens.some(t => t.kind === 'word' && dataChange.has(t.lower)));
}

/** Recognizes the SELECT forms understood by the safety lexer. */
export const isSelect = (stmt: string, dialect: Dialect) => selectShape(lexSql(stmt, dialect));

/** Lexical read shape only. A relation can be a view that invokes a function with side effects. */
export const readsOnly = (stmt: string, dialect: Dialect): boolean => readShape(lexSql(stmt, dialect), dialect);

/** The session also runs with TRANSACTION READ ONLY. Allow expressions such as COUNT(*)
 * while leaving ambiguous SQL, transaction changes and locking reads out of reporting. */
export function mysqlReportingStatement(sql: string, dialect: Dialect = 'mysql'): boolean {
  const lexed = lexSql(sql, dialect);
  const { tokens } = lexed;
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(tokens)) return false;
  if (lower(tokens[0]) === 'rollback') return mysqlRecoveryStatement(sql, dialect) === 'rollback';
  if (lower(tokens[0]) !== 'select' && lower(tokens[0]) !== 'with') return readShape(lexed, dialect);
  return selectShape(lexed) && !hasLockingClause(tokens) && !tokens.some(t => isSymbol(t, ':'));
}

function readShape(lexed: LexedSql, dialect: Dialect): boolean {
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(lexed.tokens) || hasUnknownFunctionCall(lexed.tokens) || hasLockingClause(lexed.tokens)) return false;
  // An Oracle-mode MariaDB sequence can advance without a function call, even on a profile labeled MySQL.
  if (dialect !== 'postgres' && lexed.tokens.some((token, i) => token.kind === 'symbol' && token.text === '.' &&
    /^(?:nextval|"nextval")$/i.test(lexed.tokens[i + 1]?.text ?? ''))) return false;
  // MySQL's := assigns a user variable, even inside SHOW ... WHERE.
  if (dialect !== 'postgres' && lexed.tokens.some(token => isSymbol(token, ':'))) return false;
  const first = lexed.tokens[0];
  return selectShape(lexed) || (first?.kind === 'word' && (first.lower === 'show' || first.lower === 'use'));
}

/** Relations can invoke code through views. PostgreSQL casts and operators can as well. */
function isInspection(lexed: LexedSql, dialect: Dialect): boolean {
  if (!readShape(lexed, dialect)) return false;
  const { tokens } = lexed;
  if (lower(tokens[0]) === 'show' || (dialect !== 'postgres' && lower(tokens[0]) === 'use')) return true;
  if (lower(tokens[0]) !== 'select') return false;
  const end = tokens.length - (isSymbol(tokens.at(-1), ';') ? 1 : 0);
  for (let i = 1; i < end; i++) {
    const value = tokens[i];
    if (value.kind !== 'number' && value.kind !== 'literal' && !['true', 'false', 'null'].includes(lower(value))) return false;
    if (lower(tokens[i + 1]) === 'as' && identifier(tokens[i + 2])) i += 2;
    if (++i === end) return true;
    if (!isSymbol(tokens[i], ',')) return false;
  }
  return false;
}

export function requiresProductionConfirmation(sql: string, dialect: Dialect): boolean {
  return !isInspection(lexSql(sql, dialect), dialect);
}

const clauseWords = new Set([
  'where', 'order', 'limit', 'offset', 'fetch', 'for', 'union', 'intersect', 'except', 'group', 'having',
  'window', 'qualify', 'returning', 'join', 'left', 'right', 'full', 'cross', 'natural', 'on', 'using',
]);

/** Only a direct projection of one named table can establish row identity for grid edits. */
export function editableRelation(sql: string, dialect: Dialect): { schema?: string; table: string } | undefined {
  const { tokens, uncertain, executable } = lexSql(sql, dialect);
  // MySQL verification uses prepared-statement commands that can change session diagnostics before the SELECT.
  if (dialect !== 'postgres' && tokens.some(token => isSymbol(token, '@'))) return;
  if (uncertain || executable || hasMultipleStatements(tokens)) return;
  if (tokens.at(-1)?.kind === 'symbol' && tokens.at(-1)?.text === ';') tokens.pop();
  const keyword = (t: SqlToken | undefined) => t?.kind === 'word' ? t.lower : '';
  const nameOf = (t: SqlToken) => {
    if (t.kind !== 'quoted') return dialect === 'postgres' ? t.lower : t.text;
    const quote = dialect === 'postgres' ? '"' : '`';
    return t.text.replaceAll(quote + quote, quote);
  };
  const columnKey = (t: SqlToken) => dialect === 'postgres' ? nameOf(t) : nameOf(t).toLowerCase();
  if (keyword(tokens[0]) !== 'select' || ['distinct', 'all'].includes(keyword(tokens[1]))) return;
  const from = tokens.findIndex(t => keyword(t) === 'from');
  if (from <= 1) return;

  let index = from + 1;
  let table = tokens[index++];
  if (!identifier(table)) return;
  let schema: string | undefined;
  if (isSymbol(tokens[index], '.')) {
    schema = nameOf(table);
    table = tokens[++index];
    if (!identifier(table)) return;
    index++;
  }
  let alias = table;
  if (keyword(tokens[index]) === 'as') {
    alias = tokens[++index];
    if (!identifier(alias)) return;
    index++;
  } else if (identifier(tokens[index]) && !clauseWords.has(keyword(tokens[index]))) {
    alias = tokens[index++];
  }

  const suffix = tokens.slice(index);
  if (suffix.length) {
    const first = keyword(suffix[0]);
    if (!(first === 'where' || (first === 'order' && keyword(suffix[1]) === 'by') ||
      ['limit', 'offset', 'fetch'].includes(first))) return;
    if (suffix.some(t => isSymbol(t, '(') || isSymbol(t, ')') || complexClause.has(keyword(t)))) return;
  }

  const sources = new Set<string>(), outputs = new Set<string>();
  for (let i = 1; i < from;) {
    let source = tokens[i++];
    if (isSymbol(tokens[i], '.')) {
      if (!identifier(source) || columnKey(source) !== columnKey(alias)) return;
      source = tokens[++i];
      i++;
    }
    if (isSymbol(source, '*')) {
      if (sources.size || i !== from) return;
      break;
    }
    if (!identifier(source) || sources.has(columnKey(source))) return;
    sources.add(columnKey(source));
    let output = source;
    if (keyword(tokens[i]) === 'as') {
      output = tokens[++i];
      if (i >= from || !identifier(output)) return;
      i++;
    } else if (i < from && identifier(tokens[i])) {
      output = tokens[i++];
    }
    if (outputs.has(columnKey(output))) return;
    outputs.add(columnKey(output));
    if (i !== from && (!isSymbol(tokens[i++], ',') || i === from)) return;
  }
  return schema === undefined ? { table: nameOf(table) } : { schema, table: nameOf(table) };
}

const complexClause = new Set(['from', 'select', 'union', 'intersect', 'except', 'join', 'left', 'right', 'full',
  'cross', 'natural', 'group', 'having', 'window', 'qualify', 'returning', 'for', 'lock']);

export const isEditableSelect = (sql: string, dialect: Dialect) => editableRelation(sql, dialect) !== undefined;

/** PostgreSQL transaction-control statements need no schema preflight before the next user query. */
export function isTransactionControl(sql: string, dialect: Dialect): boolean {
  const lexed = lexSql(sql, dialect), ts = lexed.tokens;
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(ts) || !ts.length) return false;
  const first = lower(ts[0]), second = lower(ts[1]), third = lower(ts[2]);
  // COMMIT/ROLLBACK PREPARED finish another, two-phase transaction, so its database must be probed.
  if (second === 'prepared') return false;
  if (['begin', 'commit', 'end', 'rollback', 'abort', 'savepoint', 'release'].includes(first)) return true;
  if (first === 'start' && second === 'transaction') return true;
  // SET SESSION CHARACTERISTICS changes defaults for future transactions. It is
  // session state, not control of the transaction currently in progress.
  return first === 'set' && (second === 'transaction' ||
    (second === 'local' && third === 'transaction'));
}

/** Explicit PostgreSQL commands that use backend session state or require two-phase recovery on the same database. */
export function requiresPostgresSessionAffinity(sql: string): boolean {
  const lexed = lexSql(sql, 'postgres'), ts = lexed.tokens;
  if (!ts.length) return false;
  const first = lower(ts[0]), second = lower(ts[1]);
  if (first === 'set') {
    // These forms are explicitly transaction-local. SET SESSION CHARACTERISTICS
    // and default_transaction_* GUCs deliberately fall through as session state.
    // Keep this fail-closed when a trailing value or comment is lexically
    // uncertain: the session-setting prefix is already unambiguous.
    if (!['local', 'transaction', 'constraints'].includes(second)) return true;
  }
  if (['reset', 'discard', 'prepare', 'execute', 'deallocate', 'listen', 'unlisten', 'declare', 'fetch', 'move', 'close', 'load'].includes(first)) return true;
  if (['commit', 'rollback'].includes(first) && second === 'prepared') return true;
  const temporary = (index: number) => {
    if (['local', 'global'].includes(lower(ts[index]))) index++;
    return ['temp', 'temporary'].includes(lower(ts[index]));
  };
  if (first === 'create') return temporary(second === 'or' && lower(ts[2]) === 'replace' ? 3 : 1);
  if (first === 'select' || first === 'with') return ts.some((token, i) => lower(token) === 'into' && temporary(i + 1));
  if (first === 'explain') {
    const from = isSymbol(ts[1], '(') ? ts.findIndex(token => isSymbol(token, ')')) + 1 : 1;
    return lower(ts.slice(from).find(token => !['analyze', 'analyse', 'verbose'].includes(lower(token)))) === 'execute';
  }
  return false;
}

/** PostgreSQL can report its ASCII encoding name or restore UTF-8 without returning database text. */
export function postgresEncodingCommand(sql: string): 'show' | 'restore' | undefined {
  const { tokens, uncertain, executable } = lexSql(sql, 'postgres');
  if (uncertain || executable || tokens.some(token => token.kind === 'quoted')) return;
  if (isSymbol(tokens.at(-1), ';')) tokens.pop();
  const command = tokens.map(token => token.lower).join(' ');
  if (command === 'show client_encoding') return 'show';
  if (/^set (?:(?:local|session) )?(?:client_encoding (?:to|=)|names) (?:utf8|unicode|'utf-?8'|'unicode')$/.test(command)) return 'restore';
}

/** A successful COMMIT/END closes the user's transaction; ROLLBACK is intentionally not included. */
export function commitsTransaction(sql: string, dialect: Dialect): boolean {
  const lexed = lexSql(sql, dialect), ts = lexed.tokens;
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(ts)) return false;
  return lower(ts[0]) === 'commit' || lower(ts[0]) === 'end' || (lower(ts[0]) === 'prepare' && lower(ts[1]) === 'transaction');
}

/** A production warning for operations that may commit work already pending on a MySQL-family session. */
export function mayImplicitlyCommit(sql: string, dialect: Dialect): boolean {
  if (dialect === 'postgres') return false;
  const lexed = lexSql(sql, dialect);
  if (lexed.executable || lexed.uncertain) return true;
  if (isSymbol(lexed.tokens.at(-1), ';')) lexed.tokens.pop();
  // Only SET STATEMENT is unwrapped: every ANALYZE keeps its conservative answer.
  const tokens = setStatementBody(lexed.tokens);
  const first = lower(tokens[0]), second = lower(tokens[1]), third = lower(tokens[2]);
  if (first === 'create' || first === 'drop') {
    const object = first === 'create' && second === 'or' && third === 'replace' ? 3 : 1;
    if (lower(tokens[object]) === 'temporary' && lower(tokens[object + 1]) === 'table') return false;
    // MariaDB can distinguish CREATE FUNCTION ... SONAME from a stored function by its syntax.
    if (dialect === 'mariadb' && first === 'create' && ['function', 'aggregate'].includes(lower(tokens[object])) &&
        lower(tokens.at(-2)) === 'soname' && tokens.at(-1)?.kind === 'literal') return false;
    return true;
  }
  if (first === 'set') {
    return second === 'password' || second === 'default' && third === 'role' && dialect === 'mysql' ||
      tokens.some((token, i) => {
        if (lower(token) !== 'autocommit' || ['global', 'persist', 'persist_only'].includes(lower(tokens[i - 1])) ||
            (isSymbol(tokens[i - 1], '.') && ['global', 'persist', 'persist_only'].includes(lower(tokens[i - 2]))) ||
            (isSymbol(tokens[i - 1], '@') && !isSymbol(tokens[i - 2], '@'))) return false;
        const equals = i + (isSymbol(tokens[i + 1], ':') ? 2 : 1);
        if (!isSymbol(tokens[equals], '=')) return false;
        const disabled = ['0', 'off', 'false'].includes(lower(tokens[equals + 1]));
        return !disabled || (tokens[equals + 2] !== undefined && !isSymbol(tokens[equals + 2], ','));
      });
  }
  // Prepared SQL, procedures and compound blocks can run DDL on the caller's transaction.
  if (['execute', 'call', 'begin', 'if', 'case', 'loop', 'while', 'repeat', 'for', 'declare'].includes(first)) return true;
  if (first === 'reset') return second !== 'persist';
  if (first === 'load') return second === 'index' || second === 'data' && dialect === 'mysql';
  return ['alter', 'rename', 'truncate', 'grant', 'revoke', 'analyze', 'check', 'optimize', 'repair', 'flush'].includes(first) ||
    (first === 'lock' || first === 'unlock') && ['table', 'tables'].includes(second) ||
    first === 'cache' && second === 'index' ||
    first === 'start' && ['transaction', 'replica', 'slave', 'group_replication'].includes(second) ||
    first === 'stop' && ['replica', 'slave', 'group_replication'].includes(second) ||
    first === 'change' && ['master', 'replication'].includes(second) ||
    ['install', 'uninstall'].includes(first) && ['plugin', 'component', 'soname'].includes(second) ||
    first === 'shutdown' && dialect === 'mariadb';
}

/** Whether a statement leaves its session holding something that is not a transaction or a table lock, and that closing it
 * would release: named locks, open handlers, XA branches, backup locks and LISTEN. Locks taken inside a routine are not visible here. */
export function holdsSession(sql: string, dialect: Dialect): boolean {
  const { tokens, uncertain, executable } = lexSql(sql, dialect);
  if (uncertain || executable) return true;
  const calls = (name: RegExp) => tokens.some((token, i) => name.test(token.text.replace(/^["`]|["`]$/g, '')) && isSymbol(tokens[i + 1], '('));
  const [first, second] = tokens.map(lower);
  if (dialect === 'postgres') return first === 'listen' || calls(/^pg_(?:try_)?advisory_lock(?:_shared)?$/i);
  return first === 'handler' || first === 'xa' || first === 'backup' || first === 'lock' && second === 'instance' || calls(/^get_lock$/i);
}

/** Table locks a statement takes on its own session. They outlive the statement, and the server never reports them in its status. */
export function mysqlTableLock(sql: string, dialect: Dialect): 'tables' | 'global' | 'released' | undefined {
  if (dialect === 'postgres') return;
  const words = lexSql(sql, dialect).tokens.filter(token => !isSymbol(token, ';')).map(token => token.kind === 'word' ? token.lower : '');
  const [first, second] = words;
  if (first === 'unlock' && /^tables?$/.test(second)) return 'released';
  if (first === 'lock' && /^tables?$/.test(second)) return 'tables';
  if (first !== 'flush') return;
  const at = words.findIndex(word => /^tables?$/.test(word));
  if (at < 1 || at > 2) return;
  const ending = words.slice(at + 1).join(' ');
  // Without a table list this stops writes on the whole server, and unlike LOCK TABLES a new transaction does not end it.
  if (/^with read lock\b/.test(ending)) return 'global';
  if (/ (?:with read lock|for export)$/.test(ending)) return 'tables';
}

const conditionWords = new Set(['and', 'or', 'xor', 'not', 'true', 'false', 'null', 'is', 'in', 'like', 'between', 'div', 'mod', 'unknown']);

/** Whether a condition, or one side of an OR in it, holds for a whole table: it names no column, or compares one to itself. */
function matchesEveryRow(tokens: SqlToken[], dialect: Dialect): boolean {
  const splitAt = (separates: (i: number) => number) => {
    const parts: SqlToken[][] = [[]];
    for (let i = 0, depth = 0; i < tokens.length; i++) {
      if (isSymbol(tokens[i], '(')) depth++;
      else if (isSymbol(tokens[i], ')')) depth--;
      const width = depth ? 0 : separates(i);
      if (width) { parts.push([]); i += width - 1; }
      else parts.at(-1)!.push(tokens[i]);
    }
    return parts;
  };
  const word = (i: number, value: string) => tokens[i].kind === 'word' && tokens[i].lower === value;
  // PostgreSQL's || concatenates and its && tests overlap.
  const pair = (i: number, value: string) => dialect !== 'postgres' && isSymbol(tokens[i], value) && isSymbol(tokens[i + 1], value);
  const either = splitAt(i => word(i, 'or') ? 1 : pair(i, '|') ? 2 : 0);
  if (either.length > 1) return either.some(part => matchesEveryRow(part, dialect));
  const both = splitAt(i => word(i, 'and') ? 1 : pair(i, '&') ? 2 : 0);
  if (both.length > 1) return both.every(part => matchesEveryRow(part, dialect));
  if (isSymbol(tokens[0], '(')) {
    let depth = 0;
    const end = tokens.findIndex(t => (depth += isSymbol(t, '(') ? 1 : isSymbol(t, ')') ? -1 : 0) === 0);
    if (end === tokens.length - 1) return matchesEveryRow(tokens.slice(1, -1), dialect);
  }
  const equals = tokens.findIndex(t => isSymbol(t, '='));
  const side = (part: SqlToken[]) => part.map(t => t.lower).join(' ');
  if (equals > 0 && tokens.every((t, i) => i === equals || identifier(t) || isSymbol(t, '.')) &&
      side(tokens.slice(0, equals)) === side(tokens.slice(equals + 1))) return true;
  // A function call such as RAND() and a MySQL @variable are not columns.
  return tokens.length > 0 && !tokens.some((t, i) => identifier(t) && !(t.kind === 'word' && conditionWords.has(t.lower)) &&
    !isSymbol(tokens[i + 1], '(') && !isSymbol(tokens[i - 1], '@'));
}

/** ALTER TABLE actions that discard rows or column values. Dropping an index, key, constraint, default or NOT NULL keeps them. */
function discardsTableData(tokens: SqlToken[]): boolean {
  const word = (t: SqlToken | undefined) => t?.kind === 'word' ? t.lower : '';
  if (word(tokens[0]) !== 'alter' || !tokens.slice(1, 4).some(t => word(t) === 'table')) return false;
  let depth = 0;
  return tokens.some((t, i) => {
    if (isSymbol(t, '(')) depth++;
    else if (isSymbol(t, ')')) depth--;
    if (depth || isSymbol(tokens[i - 1], '.')) return false;
    if (word(t) === 'truncate') return word(tokens[i + 1]) === 'partition';
    if (word(t) === 'discard') return ['partition', 'tablespace'].includes(word(tokens[i + 1]));
    return word(t) === 'drop' && !['alter', 'column'].includes(word(tokens[i - 2])) &&
      !['index', 'key', 'primary', 'foreign', 'constraint', 'check'].includes(word(tokens[i + 1]));
  });
}

/** Why a statement can change every row, remove data or run SQL that is not shown, or undefined. SQL the lexer cannot fully check is flagged on any such word. */
export function highRiskReason(sql: string, dialect: Dialect): string | undefined {
  const lexed = lexSql(sql, dialect);
  const opening = innerStatement(lexed.tokens)[0];
  const indirect = opening?.kind === 'word' && (['call', 'execute'].includes(opening.lower) || dialect === 'postgres' && opening.lower === 'do');
  if (indirect) return `${opening.lower.toUpperCase()} runs SQL that is not checked here and can change or delete data.`;
  if (lexed.uncertain || lexed.executable || hasMultipleStatements(lexed.tokens)) {
    // The server runs the text right after a versioned comment's digits (/*!50000DROP ...), where \b sees no boundary.
    return /\b(?:update|delete|truncate|drop)\b/i.test(sql.replace(/\/\*M?!\d*/g, ' ')) ? 'This SQL could not be fully checked and may run UPDATE, DELETE, TRUNCATE or DROP.' : undefined;
  }
  const tokens = innerStatement(lexed.tokens);
  const word = (t: SqlToken | undefined) => t?.kind === 'word' ? t.lower : '';
  if (word(tokens[0]) === 'truncate') return 'TRUNCATE deletes every row.';
  // A MySQL or MariaDB temporary object belongs to this session alone.
  if (word(tokens[0]) === 'drop' && word(tokens[1]) !== 'temporary') return 'DROP permanently removes database objects and any data in them.';
  if (discardsTableData(tokens)) return 'This ALTER TABLE drops columns, partitions or other stored data and can permanently remove it.';
  // shortcut: UPDATE and DELETE count only at the start of the statement (after a SET STATEMENT ... FOR or (EXPLAIN) ANALYZE
  // [FORMAT = x] prefix) or a parenthesized query; SQL run by functions or triggers is not inspected, nor is a WHERE that
  // names a column and still matches every row (id > 0). Upgrade to a parser if those need this guard.
  for (let i = 0; i < tokens.length; i++) {
    const verb = word(tokens[i]), prev = tokens[i - 1];
    if (verb !== 'update' && verb !== 'delete') continue;
    if (prev && !isSymbol(prev, '(') && !isSymbol(prev, ')') && !['analyze', 'analyse', 'verbose'].includes(word(prev))) continue;
    // Only a WHERE at the statement's own depth limits its rows; one in a subquery does not.
    let depth = 0, where = 0, end = i + 1;
    for (; end < tokens.length; end++) {
      if (isSymbol(tokens[end], '(')) depth++;
      else if (isSymbol(tokens[end], ')') && --depth < 0) break;
      else if (!depth && isSymbol(tokens[end], ';')) break;
      else if (!depth && !where && word(tokens[end]) === 'where') where = end;
      else if (!depth && where && ['order', 'limit', 'returning'].includes(word(tokens[end]))) break;
    }
    const effect = `can ${verb === 'update' ? 'change' : 'delete'} every row.`;
    if (!where) return `This ${verb.toUpperCase()} has no WHERE clause and ${effect}`;
    if (matchesEveryRow(tokens.slice(where + 1, end), dialect)) return `This ${verb.toUpperCase()} has a WHERE condition that does not depend on the row and ${effect}`;
  }
}

/** Finish a PostgreSQL transaction without leaving a new or prepared transaction behind. */
export function endsPostgresTransaction(sql: string, rollbackOnly = false): boolean {
  const { tokens, executable, uncertain } = lexSql(sql, 'postgres');
  if (executable || uncertain || hasMultipleStatements(tokens)) return false;
  if (isSymbol(tokens.at(-1), ';')) tokens.pop();
  if (tokens.some(token => token.kind !== 'word')) return false;
  if (rollbackOnly && !['rollback', 'abort'].includes(lower(tokens[0]))) return false;
  return /^(?:commit|end|rollback|abort)(?: (?:work|transaction))?(?: and no chain)?$/.test(tokens.map(token => token.lower).join(' '));
}

/** USE, SET, RESET or DISCARD: the statement may have moved the session to another schema. */
export const setsSession = (stmt: string, dialect: Dialect): boolean => {
  const s = code(stmt, dialect).trimStart();
  const pgTransactionSetting = dialect === 'postgres' &&
    /^(set\s+(transaction|local\s+transaction|constraints))\b/i.test(s);
  return !pgTransactionSetting && (/^(use|set|reset|discard)\b/i.test(s) ||
    (dialect === 'postgres' && /^(commit|rollback|abort|end)\b/i.test(s)));
};

export function selectFrom(schema: string, table: string, columns: string[], quote: (name: string) => string): string {
  const names = columns.map(quote);
  const projection = names.length > 1 ? '\n  ' + names.join(',\n  ') : ' ' + (names[0] ?? '*');
  return `SELECT${projection}\nFROM ${quote(schema)}.${quote(table)}`;
}

/** Turn grid changes into parameterised statements. `rows` are the original result rows, used for the WHERE. */
export function buildEdits(
  t: EditTarget, rows: unknown[][], ch: Changes, quote: (id: string) => string, ph: (i: number) => string,
): Edit[] {
  const table = `${quote(t.schema)}.${quote(t.table)}`;
  const col = (k: string) => {
    const name = t.columns[Number(k)];
    if (name === undefined) throw new Error(`Invalid column index ${k}`);
    return quote(name);
  };
  const val = (v: unknown) => {
    if (v !== null && typeof v !== 'string') throw new Error('Invalid cell value');
    return v;
  };
  // A bare PostgreSQL = follows the search path, where another role can plant one for varchar keys (CVE-2018-1058).
  const eq = t.tableOid ? 'OPERATOR(pg_catalog.=)' : '=';
  const where = (i: number, from: number) => {
    const row = rows[i];
    if (!row) throw new Error(`Invalid row index ${i}`);
    return {
      sql: t.pk.map((k, j) => `${quote(k)} ${eq} ${ph(from + j)}`).join(' AND '),
      params: t.pk.map(k => row[t.columns.indexOf(k)]),
    };
  };
  // Every shown column, so a row edited elsewhere, or a self-join row whose cells come from two rows, is caught.
  const check = (i: number, oid?: number) => {
    const w = where(i, 1);
    const columns = t.columns.map(quote);
    if (oid) columns.push('tableoid');
    return { sql: `SELECT ${columns.join(', ')} FROM ${table} WHERE ${w.sql} LIMIT 2 FOR UPDATE`,
      params: w.params, row: oid ? [...rows[i], String(oid)] : rows[i] };
  };
  const out: Edit[] = [], deleted = new Set(ch.deletes);
  if (deleted.size && !t.canDelete) throw new Error(incompleteDeleteProjection);
  for (const i of deleted) {
    const w = where(i, 1);
    // Detect a same-key child row during the check, and direct the write to the verified parent only.
    out.push({ sql: `DELETE FROM ${t.tableOid ? 'ONLY ' : ''}${table} WHERE ${w.sql}`,
      params: w.params, delete: true, check: check(i, t.tableOid) });
  }
  for (const [i, cells] of Object.entries(ch.updates)) {
    const keys = Object.keys(cells);
    if (deleted.has(Number(i)) || !keys.length) continue;
    const w = where(Number(i), keys.length + 1);
    const set = keys.map((k, j) => `${col(k)} = ${ph(j + 1)}`).join(', ');
    out.push({ sql: `UPDATE ${t.tableOid ? 'ONLY ' : ''}${table} SET ${set} WHERE ${w.sql}`,
      params: [...keys.map(k => val(cells[k])), ...w.params], check: check(Number(i), t.tableOid) });
  }
  for (const cells of ch.inserts) {
    const keys = Object.keys(cells);
    if (!keys.length) throw new ConnectionActionError('A new row has no values. Enter a value in it or delete it before applying.');
    out.push({
      sql: `INSERT INTO ${table} (${keys.map(col).join(', ')}) VALUES (${keys.map((_, j) => ph(j + 1)).join(', ')})`,
      params: keys.map(k => val(cells[k])),
    });
  }
  return out;
}

/** A database value as grid text. null stays null so the grid can show a NULL badge. */
export const show = (v: unknown): string | null =>
  v == null ? null
  : Buffer.isBuffer(v) ? (v.length <= 64 ? '0x' + v.toString('hex') : `BLOB (${v.length} bytes)`)
  : typeof v === 'object' ? JSON.stringify(v)
  : String(v);

// No nested quantifiers: a long run of digits that fails to match must not backtrack quadratically.
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const formulaGuard = (part: string) => {
  // Spreadsheets can ignore leading control characters, so they cannot hide a formula either.
  const value = part.replace(/^[\s\0-\x1f]+/, '').replace(/[;\t]$/, ''); // a part ends with the separator that follows it
  return /^[\t\r]/.test(part) || (/^[=+\-@]/.test(value) && !NUMBER.test(value)) ? `'${part}` : part;
};
// A cell a spreadsheet would run as a formula gets a leading ', so exported data cannot run commands. Numbers stay.
// A spreadsheet that splits on ';' or tab starts a cell after each of them, so each such part is guarded too.
const csvCell = (v: string | null) => {
  if (v == null) return '';
  if (!v) return '""'; // An empty string, unlike NULL, is a quoted empty field.
  v = formulaGuard(v).split(/(?<=[;\t])/).map((part, i) => i ? formulaGuard(part) : part).join('');
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
};
export const toCsv = (rows: unknown[][]): string => rows.map((row, r) => row.map((value, c) => {
  const cell = csvCell(Buffer.isBuffer(value) ? '0x' + value.toString('hex') : show(value));
  // Excel reads a file that starts with sep= as choosing the delimiter, which the guard above would not split on.
  return !r && !c && /^sep=/i.test(cell) ? `"${cell}"` : cell;
}).join(',')).join('\r\n');
