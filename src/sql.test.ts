import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitStatements, splitForExecution, isCompleteStatementSelection, statementAt, uncertainSplit, triggerSqlPreview, isSelect, isEditableSelect, editableRelation, isTransactionControl, commitsTransaction, mayImplicitlyCommit, postgresEncodingCommand, requiresPostgresSessionAffinity,
  endsPostgresTransaction, readsOnly, requiresProductionConfirmation, mayWriteNontransactionally, mysqlRecoveryStatement, setsSession, selectFrom, buildEdits, show, toCsv, queryMarkerScan, highRiskReason, mysqlAutocommitWrite, mysqlTableLock, holdsSession } from './sql.ts';
import type { Dialect } from './sql.ts';

const texts = (sql: string, d: Dialect) => splitStatements(sql, d).map(s => s.text);

test('MySQL-family writes are recognized even with CTEs, comments, or alternate write verbs', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const sql of [
      '/* batch */ UPDATE orders SET fee = 5', 'INSERT INTO orders VALUES (1)', 'DELETE FROM orders WHERE id = 5',
      'REPLACE INTO orders VALUES (1)', "LOAD DATA INFILE 'orders.csv' INTO TABLE orders", "LOAD XML INFILE 'orders.xml' INTO TABLE orders",
      'WITH ids (id) AS (SELECT 1), chosen AS (SELECT id FROM ids) UPDATE orders SET fee = 5',
      'WITH ids AS (SELECT 1) DELETE FROM orders WHERE id = 5', '/*! UPDATE orders SET fee = 5 */',
    ]) assert.equal(mayWriteNontransactionally(sql, dialect), true, sql);
    for (const sql of [
      'SELECT 1', 'SHOW WARNINGS', 'ROLLBACK WORK', 'ALTER TABLE orders ADD COLUMN note TEXT',
    ]) assert.equal(mayWriteNontransactionally(sql, dialect), false, sql);
    assert.equal(mysqlRecoveryStatement('ROLLBACK TO SAVEPOINT before_import', dialect), 'rollback');
    assert.equal(mysqlRecoveryStatement('/* check remaining errors */ SHOW WARNINGS LIMIT 5', dialect), 'diagnostics');
    assert.equal(mysqlRecoveryStatement('ROLLBACK WORK; SELECT 1', dialect), undefined);
  }
  assert.equal(mayWriteNontransactionally('UPDATE orders SET fee = 5', 'postgres'), false);
});

test('query markers only accept standalone top-level SQL comments', () => {
  const token = '00000000-0000-4000-8000-000000000001';
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) {
    const sql = `SELECT 'inside\n-- SQL Workbench bound query fake\ninside';\n/* -- SQL Workbench bound query fake */\n-- SQL Workbench bound query ${token}\n`;
    const scan = queryMarkerScan(sql, dialect);
    assert.equal(scan.ambiguous, false, dialect);
    assert.deepEqual(scan.markers.map(marker => [marker.start, marker.token]), [[sql.lastIndexOf('-- SQL'), token]], dialect);
  }
  const dollar = `SELECT $body$\n-- SQL Workbench bound query fake\n$body$;\n-- Database Workbench bound query ${token}\n`;
  assert.deepEqual(queryMarkerScan(dollar, 'postgres').markers.map(marker => marker.token), [token]);
  assert.deepEqual(queryMarkerScan('/* outer /* -- SQL Workbench bound query fake */\n-- SQL Workbench bound query fake */\n-- SQL Workbench bound query ' + token, 'postgres').markers.map(marker => marker.token), [token]);
});

test('query marker scanning fails closed for unfinished or dialect-ambiguous SQL', () => {
  const token = '00000000-0000-4000-8000-000000000002';
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) {
    for (const sql of [
      `SELECT 'unfinished\n-- SQL Workbench bound query ${token}\n`,
      `/* unfinished\n-- SQL Workbench bound query ${token}\n`,
    ]) {
      const scan = queryMarkerScan(sql, dialect);
      assert.equal(scan.ambiguous, true, `${dialect}: ${JSON.stringify(sql)}`);
      assert.deepEqual(scan.markers, []);
    }
  }
  const unfinishedDollar = `SELECT $body$ unfinished\n-- SQL Workbench bound query ${token}\n`;
  const dollarScan = queryMarkerScan(unfinishedDollar, 'postgres');
  assert.equal(dollarScan.ambiguous, true);
  assert.deepEqual(dollarScan.markers, []);
  const modeDependent = String.raw`SELECT 'a\';
-- SQL Workbench bound query ${token}
`;
  assert.equal(queryMarkerScan(modeDependent, 'mysql').ambiguous, true);
  assert.equal(queryMarkerScan(modeDependent).ambiguous, true);
  const bracketName = `SELECT 1 AS [a]]b\n-- SQL Workbench bound query ${token}\nc]`;
  assert.equal(queryMarkerScan(bracketName, 'mariadb').ambiguous, true);
  assert.equal(queryMarkerScan(bracketName, 'mysql').ambiguous, true);
  assert.equal(queryMarkerScan("SELECT 'unfinished").ambiguous, false); // ordinary Run remains unbound without marker candidates
  assert.equal(queryMarkerScan("SELECT 'unfinished", 'mysql', true).canAppend, false);
  const earlier = queryMarkerScan(`-- SQL Workbench bound query ${token}\nSELECT 'unfinished`, 'mysql');
  assert.equal(earlier.ambiguous, false);
  assert.equal(earlier.markers[0]?.token, token);
});

test('query marker scanning preserves CRLF line endings', () => {
  const token = '00000000-0000-4000-8000-000000000003';
  const sql = `SELECT 1;\r\n  -- SQL Workbench bound query ${token}\r\n`;
  const scan = queryMarkerScan(sql, 'mysql');
  assert.equal(scan.ambiguous, false);
  assert.equal(scan.markers[0]?.token, token);
  assert.equal(sql.slice(scan.markers[0].start, scan.markers[0].end), `  -- SQL Workbench bound query ${token}`);
  for (const separator of ['\r', '\u2028', '\u2029']) {
    assert.deepEqual(queryMarkerScan(`-- ordinary comment${separator}-- SQL Workbench bound query ${token}`, 'postgres').markers, []);
  }
});

test('build SELECT with an all-column or quoted column projection', () => {
  const backtick = (name: string) => '`' + name.replaceAll('`', '``') + '`';
  const doubleQuote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
  assert.equal(selectFrom('shop', 'order`items', [], backtick), 'SELECT *\nFROM `shop`.`order``items`');
  assert.equal(selectFrom('shop', 'order', ['total'], doubleQuote), 'SELECT "total"\nFROM "shop"."order"');
  const sql = selectFrom('sales data', 'order', ['before;after', 'a"b'], doubleQuote);
  assert.equal(sql, 'SELECT\n  "before;after",\n  "a""b"\nFROM "sales data"."order"');
  assert.deepEqual(texts(sql + ';', 'postgres'), [sql]);
});

test('split: basics, offsets, comment-only tail dropped', () => {
  const sql = 'SELECT 1;\n  SELECT 2 ;\n-- done\n';
  const s = splitStatements(sql, 'mysql');
  assert.deepEqual(s.map(x => x.text), ['SELECT 1', 'SELECT 2']);
  assert.equal(sql.slice(s[1].start, s[1].end), 'SELECT 2');
});

test('split: semicolons inside strings, identifiers and comments', () => {
  assert.deepEqual(texts("SELECT 'a;b', \"c;d\", `e;f`; SELECT 2", 'mysql'), ["SELECT 'a;b', \"c;d\", `e;f`", 'SELECT 2']);
  assert.deepEqual(texts("SELECT 'it''s;'; SELECT 2", 'postgres'), ["SELECT 'it''s;'", 'SELECT 2']);
  assert.deepEqual(texts('SELECT 1 /* ; */ + 1; -- x;y\nSELECT 2', 'mysql'), ['SELECT 1 /* ; */ + 1', '-- x;y\nSELECT 2']);
});

test('split: dialect differences', () => {
  // backslash escapes a quote in MySQL, not in a standard PostgreSQL string
  assert.deepEqual(texts("SELECT 'a\\';b'; SELECT 2", 'mysql'), ["SELECT 'a\\';b'", 'SELECT 2']);
  assert.deepEqual(texts("SELECT 'a\\'; SELECT 2", 'postgres'), ["SELECT 'a\\'", 'SELECT 2']);
  assert.deepEqual(texts("SELECT E'a\\';b'; SELECT 2", 'postgres'), ["SELECT E'a\\';b'", 'SELECT 2']);
  // # is a comment in MySQL, an operator in PostgreSQL
  assert.deepEqual(texts('SELECT 1 # a;b\n; SELECT 2', 'mysql'), ['SELECT 1 # a;b', 'SELECT 2']);
  assert.deepEqual(texts("SELECT a #> '{b}'; SELECT 2", 'postgres'), ["SELECT a #> '{b}'", 'SELECT 2']);
  // MySQL needs whitespace after -- for it to be a comment
  assert.deepEqual(texts('SELECT 5--3; SELECT 2', 'mysql'), ['SELECT 5--3', 'SELECT 2']);
});

test('automatic splitting detects the first uncertain boundary even ahead of a later agreed statement', () => {
  const sql = String.raw`SELECT 0;
SELECT 'a\'; -- literal quote ends here ';
SELECT 2;
SELECT 3;`;
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) {
    const { statements, ambiguousAt } = splitForExecution(sql, dialect);
    assert.equal(ambiguousAt, 1);
    assert.equal(statementAt(statements, 2, sql, dialect)?.text, 'SELECT 0');
    const later = statementAt(statements, sql.indexOf('SELECT 3'), sql, dialect);
    assert.equal(later?.text, 'SELECT 3');
    assert.ok(statements.indexOf(later!) >= ambiguousAt);
  }
});

test('automatic splitting checks boundaries after a session quote mode change', () => {
  const literal = String.raw`SELECT 'path\'`;
  for (const [dialect, setMode, statement] of [
    ['mysql', "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'", literal],
    ['mariadb', "SET SESSION sql_mode = 'ANSI_QUOTES'", String.raw`SELECT 1 AS "name\"`],
    ['postgres', 'SET standard_conforming_strings = off', String.raw`SELECT 'a\'; b'`],
  ] as const) {
    assert.equal(splitForExecution(`${setMode}; ${statement}; SELECT 2;`, dialect).ambiguousAt, 1);
    assert.equal(splitForExecution(`${setMode}; SELECT 'plain'; SELECT 2;`, dialect).ambiguousAt, undefined);
  }
  assert.equal(splitForExecution(literal, 'mysql').ambiguousAt, undefined);
  assert.equal(splitForExecution(String.raw`SELECT 'a\'; b';`, 'mysql').ambiguousAt, 0);
});

test('automatic splitting accepts backslashes and PostgreSQL escape continuations when the boundaries agree', () => {
  const unchanged = String.raw`SELECT 'C:\temp\\'; SELECT 2;`;
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) {
    const { statements, ambiguousAt } = splitForExecution(unchanged, dialect);
    assert.equal(ambiguousAt, undefined);
    assert.equal(statements.length, 2);
  }
  const escape = String.raw`SELECT E'it''s' -- continued below
'a\';b'`;
  const { statements, ambiguousAt } = splitForExecution(`${escape}; SELECT 2;`, 'postgres');
  assert.equal(ambiguousAt, undefined);
  assert.deepEqual(statements.map(s => s.text), [escape, 'SELECT 2']);
});

test('automatic MariaDB splitting refuses unknown MSSQL bracket boundaries, including escaped closing brackets', () => {
  const sql = 'SELECT 1 AS [order;label]; SELECT 2 AS [safe];';
  const result = splitForExecution(sql, 'mariadb');
  // The returned statements use the normal MariaDB lexer; the ambiguity index
  // tells automatic callers not to run either interpretation without selection.
  assert.deepEqual(result.statements.map(statement => statement.text), [
    'SELECT 1 AS [order', 'label]', 'SELECT 2 AS [safe]',
  ]);
  assert.equal(result.ambiguousAt, 0);
  assert.equal(splitForExecution(sql, 'mysql').ambiguousAt, 0);

  const escaped = splitForExecution('SELECT 1 AS [a]];b]; SELECT 2;', 'mariadb');
  assert.equal(escaped.ambiguousAt, 0);
  assert.deepEqual(escaped.statements.map(statement => statement.text), ['SELECT 1 AS [a]]', 'b]', 'SELECT 2']);

  // A bracketed name with no embedded delimiter has the same boundaries in
  // both modes and remains safe for Run All.
  assert.equal(splitForExecution('SELECT 1 AS [order]; SELECT 2;', 'mariadb').ambiguousAt, undefined);
});

test('ambiguous explicit selections must cover one complete statement with absolute offsets', () => {
  const sql = '  SELECT 1 AS [order;label]; SELECT 2;  ';
  const statementEnd = sql.indexOf(';', sql.indexOf(']'));
  const delimiterEnd = statementEnd + 1;
  assert.equal(isCompleteStatementSelection(sql, 'mariadb', 0, statementEnd), true);
  assert.equal(isCompleteStatementSelection(sql, 'mariadb', 2, delimiterEnd), true);
  assert.equal(isCompleteStatementSelection(sql, 'mariadb', 0, sql.length), false);
  assert.equal(isCompleteStatementSelection(sql, 'mariadb', 0, sql.indexOf(']')), false);
  assert.equal(isCompleteStatementSelection(sql, 'mariadb', sql.indexOf('label'), delimiterEnd), false);

  const quote = String.raw`SELECT 'a\'; b'; SELECT 2;`;
  const quoteEnd = quote.indexOf(';', quote.indexOf("b'"));
  assert.equal(isCompleteStatementSelection(quote, 'mysql', 0, quoteEnd), true);
  assert.equal(isCompleteStatementSelection(quote, 'mysql', 0, quote.indexOf(';') + 1), true);

  // Unbound, unambiguous selections still permit selecting an expression or
  // subrange; callers only use this predicate after an ambiguous split.
  const ordinary = 'SELECT value + other FROM t;';
  assert.equal(isCompleteStatementSelection(ordinary, 'mysql', 7, 20), true);

  const two = 'SELECT 0; SELECT 1 AS [a;b]; SELECT 2 AS [c;d]; SELECT 3;';
  const secondStart = two.indexOf('SELECT 1');
  const secondEnd = two.indexOf(';', two.indexOf(']', secondStart));
  const thirdStart = two.indexOf('SELECT 2');
  const thirdEnd = two.indexOf(';', two.indexOf(']', thirdStart));
  assert.equal(isCompleteStatementSelection(two, 'mariadb', secondStart, secondEnd), true);
  assert.equal(isCompleteStatementSelection(two, 'mariadb', thirdStart, thirdEnd), true);
  assert.equal(isCompleteStatementSelection(two, 'mariadb', two.indexOf('[a;') + 1, secondEnd), false);
  assert.equal(isCompleteStatementSelection(two, 'mariadb', two.indexOf('SELECT 3'), two.length), true);
});

test('split: PostgreSQL dollar quoting', () => {
  const fn = 'CREATE FUNCTION f() RETURNS int AS $body$ BEGIN RETURN 1; END; $body$ LANGUAGE plpgsql';
  assert.deepEqual(texts(`${fn}; SELECT $$a;b$$; SELECT $1`, 'postgres'), [fn, 'SELECT $$a;b$$', 'SELECT $1']);
  // A tag can hold non-ASCII letters, and after one a `$` belongs to the identifier.
  const tagged = fn.replaceAll('$body$', '$é$');
  assert.deepEqual(texts(`${tagged}; SELECT 1 AS é$a$; SELECT 2 AS é$a$`, 'postgres'), [tagged, 'SELECT 1 AS é$a$', 'SELECT 2 AS é$a$']);
});

test('split: Run Statement keeps all PostgreSQL rule actions', () => {
  const rule = `CREATE OR REPLACE RULE track_note AS ON UPDATE TO note DO ALSO (
    INSERT INTO note_log VALUES ('old; value');
    INSERT INTO note_log VALUES (lower(NEW.value));
  )`;
  const script = `${rule};\nSELECT * FROM note_log;`;
  const statements = splitStatements(script, 'postgres');
  assert.deepEqual(statements.map(s => s.text), [rule, 'SELECT * FROM note_log']);
  assert.equal(statementAt(statements, script.indexOf('lower(NEW.value)'), script, 'postgres')?.text, rule);
});

test('readsOnly: Oracle-mode sequence access is a write on MySQL-compatible profiles', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    assert.equal(readsOnly('SELECT app.invoice_seq./* comment */NeXtVaL FROM dual', dialect), false);
    assert.equal(readsOnly('SELECT `invoice_seq`.`NEXTVAL` FROM dual', dialect), false);
    assert.equal(readsOnly('SELECT "invoice_seq"."NEXTVAL" FROM dual', dialect), false);
    assert.equal(readsOnly("SELECT 'invoice_seq.NEXTVAL' FROM dual", dialect), true);
  }
});

test('readsOnly: characters the servers lex differently are never assumed safe', () => {
  for (const sql of ["SELECT $é$'$é$, nextval('s'), $é$'$é$", "SELECT 1 AS é$a$, nextval('s') AS é$a$"]) {
    assert.ok(!readsOnly(sql, 'postgres'), sql);
  }
  for (const sql of ["SELECT 1 --\x01 '\n , sleep(5) --\x01 '", 'SELECT 1 AS  x FROM dual HAVING 0 -- x + sleep(5)',
    "SELECT 1 --\f '\n , sleep(5) --\f '", 'SELECT * FROM café']) {
    for (const dialect of ['mysql', 'mariadb'] as const) assert.ok(!readsOnly(sql, dialect), JSON.stringify(sql));
  }
  // Inside quotes and comments they are inert.
  assert.ok(readsOnly("SELECT 'café', \"naïve\" FROM `tëst` -- é\n/* ü */", 'mysql'));
  assert.ok(readsOnly('SELECT $é$x$é$ FROM "tëst" -- é', 'postgres'));
});

test('production confirms MariaDB MSSQL bracket names, which the safety lexer cannot read', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const sql of ["SHOW COLUMNS FROM [x'] WHERE SETVAL(s, 1000) IS NULL OR fw() IS NULL -- '", 'SHOW COLUMNS FROM [x#] WHERE fw() IS NULL']) {
      assert.equal(readsOnly(sql, dialect), false, sql);
      assert.equal(requiresProductionConfirmation(sql, dialect), true, sql);
    }
    // Brackets inside strings and comments are inert.
    assert.equal(requiresProductionConfirmation("SHOW COLUMNS FROM t LIKE '[a]%' -- [", dialect), false);
  }
});

test('split: MariaDB quotes, line comments and executable comments', () => {
  const query = 'SELECT 1 AS `a;b` # comment; ignored';
  const executable = '/*M!100100 SET @example = 1 */';
  const script = `${query}\n; ${executable}; SELECT @example`;
  assert.deepEqual(texts(script, 'mariadb'), [query, executable, 'SELECT @example']);
  assert.deepEqual(texts(script, 'mysql'), [query, executable, 'SELECT @example']);
  assert.equal(statementAt(splitStatements(script, 'mysql'), script.indexOf(executable), script)?.text, executable);
  assert.deepEqual(texts(`${executable};`, 'postgres'), []);
});

test('split: a stored program stays one statement, so Run Statement never runs a body line alone', () => {
  const proc = `CREATE DEFINER=\`root\`@\`%\` PROCEDURE purge_old()
BEGIN
  DELETE FROM sessions WHERE expires_at < NOW();
  IF 1 THEN SELECT CASE WHEN 1 THEN 'a' END AS c, t.end FROM t; END IF;
  CASE 1 WHEN 1 THEN DELETE FROM audit_log; END CASE;
  inner_block: BEGIN SELECT 1; END inner_block;
END`;
  for (const sql of [`DELIMITER //\n${proc} //\n  delimiter ;\nSELECT 1;`, `DELIMITER $$\n${proc}$$\nDELIMITER ;\nSELECT 1`, `${proc};\nSELECT 1;`]) {
    const all = splitStatements(sql, 'mysql');
    assert.deepEqual(all.map(s => s.text), [proc, 'SELECT 1']);
    assert.equal(statementAt(all, sql.indexOf('audit_log'), sql)?.text, proc);
  }
  const trigger = 'CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = 2; END';
  assert.deepEqual(texts(`${trigger}; SELECT 1`, 'mariadb'), [trigger, 'SELECT 1']);
  assert.deepEqual(texts('BEGIN NOT ATOMIC SELECT 1; SELECT 2; END; SELECT 3', 'mariadb'), ['BEGIN NOT ATOMIC SELECT 1; SELECT 2; END', 'SELECT 3']);
  // MariaDB FOR loops, numeric and cursor, close with END FOR, which does not end the enclosing BEGIN.
  for (const block of [
    'CREATE PROCEDURE p() BEGIN FOR i IN 1..3 DO INSERT INTO t VALUES (i); END FOR; SELECT 1; END',
    'BEGIN NOT ATOMIC FOR i IN 1..3 DO INSERT INTO t VALUES (i); END FOR; SELECT 1; END',
    'BEGIN NOT ATOMIC DECLARE c CURSOR FOR SELECT a FROM t; FOR r IN c DO INSERT INTO u VALUES (r.a); END FOR; END',
  ]) {
    assert.deepEqual(texts(`${block}; SELECT 2;`, 'mariadb'), [block, 'SELECT 2']);
  }
  // A transaction's BEGIN and a quoted `begin` open no block.
  assert.deepEqual(texts("BEGIN; UPDATE t SET `begin` = 'BEGIN'; COMMIT", 'mysql'), ['BEGIN', "UPDATE t SET `begin` = 'BEGIN'", 'COMMIT']);
  const fn = 'CREATE FUNCTION reset() RETURNS int LANGUAGE sql\nBEGIN ATOMIC\n  DELETE FROM jobs;\n  SELECT CASE WHEN true THEN 1 END;\nEND';
  assert.deepEqual(texts(`${fn};\nBEGIN;\nSELECT 1;\nEND;`, 'postgres'), [fn, 'BEGIN', 'SELECT 1', 'END']);
  // DELIMITER is a mysql client command, not PostgreSQL.
  assert.deepEqual(texts('DELIMITER //\nSELECT 1;', 'postgres'), ['DELIMITER //\nSELECT 1']);
});

test('statementAt picks a statement only for a cursor in it, its leading comments or the rest of its last line', () => {
  const sql = '\n\n-- first\nSELECT 1;  -- same line\n\n  \n-- lead\nDELETE FROM orders;\n\n\n-- notes\n\n';
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) {
    const all = splitStatements(sql, dialect), at = (offset: number) => statementAt(all, offset, sql, dialect)?.codeStart;
    const select = sql.indexOf('SELECT 1'), del = sql.indexOf('DELETE');
    assert.equal(at(sql.indexOf('ECT 1')), select); // inside, or where a selection starts
    assert.equal(at(sql.indexOf(';') + 1), select); // just after ;
    assert.equal(at(sql.indexOf('same')), select); // same line, past the delimiter
    assert.equal(at(sql.indexOf('\n', sql.indexOf('same'))), select);
    assert.equal(at(sql.indexOf('first')), select); // leading comment
    assert.equal(at(sql.indexOf('lead')), del);
    assert.equal(at(sql.indexOf('orders;') + 7), del);
    // Blank lines before and between statements, and everything after the last one, including its trailing comment.
    for (const offset of [0, 1, sql.indexOf('\n\n  \n') + 1, sql.indexOf('  \n-- lead') + 1]) assert.equal(at(offset), undefined, String(offset));
    for (let offset = sql.indexOf('orders;') + 8; offset <= sql.length; offset++) assert.equal(at(offset), undefined, String(offset));
  }
  // Without a delimiter, the last statement's `next` is the end of the file, but a blank line after it is still outside.
  const open = 'SELECT 1;\nDELETE FROM orders  \n\n';
  assert.equal(statementAt(splitStatements(open, 'mysql'), open.indexOf('  \n') + 2, open)?.text, 'DELETE FROM orders');
  for (const offset of [open.length - 1, open.length]) assert.equal(statementAt(splitStatements(open, 'mysql'), offset, open), undefined);
  assert.equal(statementAt([], 0, ''), undefined);
  const adjacent = 'SELECT 1;SELECT 2;';
  assert.equal(statementAt(splitStatements(adjacent, 'mysql'), 8, adjacent)?.text, 'SELECT 1');
  assert.equal(statementAt(splitStatements(adjacent, 'mysql'), 9, adjacent)?.text, 'SELECT 2');
});

test('statementAt with the text keeps a cursor past `;` on the same line with its statement', () => {
  for (const tail of [' ', '  -- check first', ' # note']) {
    const sql = `SELECT 1;${tail}\nDELETE FROM staging;`;
    assert.equal(statementAt(splitStatements(sql, 'mysql'), sql.indexOf('\n'), sql, 'mysql')?.text, 'SELECT 1', JSON.stringify(tail));
  }
  const adjacent = 'SELECT 1; SELECT 2;';
  assert.equal(statementAt(splitStatements(adjacent, 'mysql'), adjacent.indexOf('SELECT 2'), adjacent, 'mysql')?.text, 'SELECT 2');
  const blank = 'SELECT 1;\n\nSELECT 2;';
  assert.equal(statementAt(splitStatements(blank, 'mysql'), blank.indexOf('\n') + 1, blank, 'mysql'), undefined);
});

test('a stored program the splitter misjudges makes the split uncertain for Run Statement', () => {
  const at = (sql: string, dialect: 'mysql' | 'mariadb' | 'postgres', marker: string) => {
    const all = splitStatements(sql, dialect);
    return uncertainSplit(all, all.indexOf(statementAt(all, sql.lastIndexOf(marker), sql, dialect)!), dialect);
  };
  // Every statement after a stored program or block in the same run of `;`-ended statements is refused: an unquoted
  // `end` column, a body without BEGIN or a CASE statement can each end the body early.
  for (const [sql, dialect, marker] of [
    ['CREATE PROCEDURE p() BEGIN UPDATE staging SET end = 0; DELETE FROM staging; END;\nSELECT 1;', 'mysql', 'DELETE'],
    ['CREATE PROCEDURE p() BEGIN UPDATE promo SET active = 0 WHERE NOW() NOT BETWEEN start AND end; DELETE FROM promo; END;', 'mysql', 'DELETE'],
    ['CREATE PROCEDURE c(x INT) CASE x WHEN 1 THEN SELECT 1; DELETE FROM booking; ELSE SELECT 2; END CASE;', 'mysql', 'DELETE'],
    ["CASE @mode WHEN 1 THEN SELECT 'one'; DELETE FROM booking; ELSE SELECT 2; END CASE;", 'mariadb', 'DELETE'],
    ['CREATE PROCEDURE p AS n INT; BEGIN SELECT 1 INTO n; DELETE FROM t; END;', 'mariadb', 'DELETE'],
    ['CREATE TRIGGER trg BEFORE UPDATE ON t FOR EACH ROW IF (NEW.x > 0) THEN SET NEW.y = 1; DELETE FROM users; END IF;', 'mysql', 'DELETE'],
    ['/*!50003 CREATE PROCEDURE p() BEGIN */ DELETE FROM a; DELETE FROM b; /*!50003 END */;', 'mysql', 'DELETE FROM b'],
    ['CREATE PROCEDURE p() BEGIN DELETE FROM staging; END;\nSELECT 1;', 'mysql', 'SELECT 1'],
    ['CREATE FUNCTION f() RETURNS INT DETERMINISTIC RETURN IF(1, 2, 3);\nSELECT 1;', 'mysql', 'SELECT 1'],
    // A bare PostgreSQL END after a BEGIN ATOMIC body would commit the session's transaction.
    ['CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1 end; END;', 'postgres', 'END;'],
    ['CREATE FUNCTION t() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END, CASE WHEN true THEN 2 END; DELETE FROM users; SELECT 1; END;', 'postgres', 'DELETE'],
    ['CREATE FUNCTION t() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END, CASE WHEN true THEN 2 END; DELETE FROM users; SELECT 1; END;', 'postgres', 'END;'],
  ] as const) assert.ok(at(sql, dialect, marker), sql);
  for (const [sql, dialect] of [
    ["CREATE TABLE IF NOT EXISTS periods (begin DATE, `end` DATE, event INT);\nDROP TABLE IF EXISTS old;\nSELECT 1;", 'mysql'],
    ["CREATE FUNCTION f() RETURNS int AS $$ BEGIN IF true THEN RETURN 1; END IF; END $$ LANGUAGE plpgsql;\nSELECT 1;", 'postgres'],
    ['DELIMITER $$\nCREATE PROCEDURE p() BEGIN DELETE FROM staging; END$$\nDELIMITER ;\nSELECT 1;', 'mysql'],
    ['DELIMITER //\nCREATE PROCEDURE p() BEGIN DELETE FROM staging; END//\nSELECT 1//', 'mariadb'],
    ['BEGIN;\nBEGIN WORK;\nSELECT IF(1, 2, 3), CASE WHEN 1 THEN 2 END;\nSELECT 1;', 'mysql'],
    // The piece that starts the block is allowed: cut short, it is a syntax error.
    ['CREATE PROCEDURE p() IF @x THEN SELECT 1; END IF;', 'mysql'],
  ] as const) assert.ok(!at(sql, dialect, 'SELECT 1'), sql);
});

test('the DELIMITER line-start check stays linear on one long line of statement starts', () => {
  // Rescanning the line at each `;delimiter ` took seconds here, four times as long per doubling.
  const line = ';delimiter '.repeat(64_000);
  const started = performance.now();
  assert.equal(splitStatements(line, 'mysql').length, 64_000);
  assert.equal(isCompleteStatementSelection(`SELECT 1;\n[x];\n${line}`, 'mysql', 0, 9), true);
  assert.ok(performance.now() - started < 1000);
  // Only blanks before it on its line still make it the client's command.
  for (const lead of ['', '  ', '\t', '\r', ' ', ' \r\n ']) {
    assert.deepEqual(texts(`SELECT 1;\n${lead}delimiter //\nSELECT 2//`, 'mysql'), ['SELECT 1', 'SELECT 2'], JSON.stringify(lead));
  }
  assert.deepEqual(texts('SELECT 1; delimiter //', 'mysql'), ['SELECT 1', 'delimiter //']);
});

test('statementAt keeps a cursor just past a custom delimiter with its statement', () => {
  for (const [delimiter, tail] of [['$$', ''], ['$$', ' '], ['//', '  -- done']]) {
    const proc = 'CREATE PROCEDURE p() BEGIN SELECT 1; END';
    const sql = `DELIMITER ${delimiter}\n${proc}${delimiter}${tail}\nDROP TABLE orders${delimiter}`;
    const cursor = sql.indexOf(delimiter, sql.indexOf('END')) + delimiter.length + tail.length;
    assert.equal(statementAt(splitStatements(sql, 'mysql'), cursor, sql, 'mysql')?.text, proc, JSON.stringify(tail));
  }
});

test('split: a DEFINER with an IP host and a comment before NOT ATOMIC keep a body together', () => {
  const proc = 'CREATE DEFINER=root@127.0.0.1 PROCEDURE p() BEGIN SELECT 1; SELECT 2; END';
  assert.deepEqual(texts(`${proc};\nSELECT 3;`, 'mysql'), [proc, 'SELECT 3']);
  const block = 'BEGIN /* c */ NOT ATOMIC SELECT 1; SELECT 2; END';
  assert.deepEqual(texts(`${block};\nSELECT 3;`, 'mariadb'), [block, 'SELECT 3']);
});

test('Run Statement selects an entire MySQL or MariaDB ALTER EVENT compound body', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const definer of ['', "DEFINER = 'first last' @ 'localhost' ", 'DEFINER=CURRENT_USER() ', 'DEFINER = `event`@`%` ']) {
      const definition = `ALTER ${definer}EVENT sample DO BEGIN SET @marker = 1; SET @marker = 2; END`;
      const sql = `SELECT 1;\n${definition};\nSELECT 2;`;
      const statements = splitStatements(sql, dialect);
      assert.deepEqual(statements.map(s => s.text), ['SELECT 1', definition, 'SELECT 2']);
      assert.equal(statementAt(statements, sql.indexOf('@marker = 2'), sql, dialect)?.text, definition);
    }
  }
});

test('trigger preview removes the outer wrapper and keeps the statements and comments', () => {
  const body = "  BEGIN\r\n    SET NEW.note = 'value; END';\r\n  END;\r\n  -- after nested block";
  assert.equal(triggerSqlPreview(`-- before wrapper\r\nbegin\r\n${body}\r\nEnd;`), `-- before wrapper\r\n${body}`);
  assert.equal(triggerSqlPreview('BEGIN SET NEW.note = NULL; END'), 'SET NEW.note = NULL;');
  assert.equal(triggerSqlPreview('BEGIN END'), '');
  for (const sql of ["SET NEW.note = 'BEGIN END'", 'outer_block: BEGIN SET NEW.note = NULL; END outer_block',
    'CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql']) {
    assert.equal(triggerSqlPreview(sql), sql);
  }
});

test('trigger preview returns a long server-supplied body unchanged instead of splitting it', () => {
  // Uncapped, splitting this body re-lexes it at each of its 100,000 `begin` words: minutes of a frozen extension host.
  const sql = 'BEGIN\n  SET ' + Array(100_000).fill('@begin = 1').join(', ') + ';\nEND';
  assert.equal(triggerSqlPreview(sql), sql);
});

test('the MySQL/MariaDB splitter and safety classifier agree on dash comments', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const control of ['\v', '\f', '\x01', '\x7f']) {
      const first = `SELECT 1 --${control}comment;\n`;
      assert.deepEqual(texts(`${first};SELECT 2;`, dialect), [first.trimEnd(), 'SELECT 2']);
      assert.equal(readsOnly(first, dialect), false);
    }
    assert.deepEqual(texts('SELECT 1 --\u00a0value;SELECT 2;', dialect), ['SELECT 1 --\u00a0value', 'SELECT 2']);
    assert.equal(readsOnly('SELECT 1 --\u00a0value', dialect), false);
  }
});

test('split: PostgreSQL block comments nest, so commented-out statements stay comments', () => {
  const sql = '/* disabled\nUPDATE accounts SET balance = 0 /* reset */;\nDELETE FROM accounts;\n*/\nSELECT count(*) FROM accounts;';
  assert.deepEqual(texts(sql, 'postgres'), [sql.slice(0, -1)]);
  assert.deepEqual(texts('/* a /* b */ c */ SELECT 1; SELECT 2', 'postgres'), ['/* a /* b */ c */ SELECT 1', 'SELECT 2']);
  assert.ok(isSelect('/* a /* b */ DELETE */ SELECT 1', 'postgres'));
  assert.ok(!isSelect('/* a /* b */ SELECT */ DELETE FROM t', 'postgres'));
});

test('statementAt keeps the outer portion of a nested PostgreSQL trailing comment with the previous statement', () => {
  const sql = 'SELECT 1; /* outer /* inner */ outer tail */ SELECT 2;';
  const statements = splitStatements(sql, 'postgres');
  for (const marker of ['outer /*', 'inner', 'outer tail']) {
    assert.equal(statementAt(statements, sql.indexOf(marker), sql, 'postgres')?.text, 'SELECT 1');
  }
  assert.equal(statements[1].codeStart, sql.indexOf('SELECT 2'));
  assert.equal(statementAt(statements, statements[1].codeStart, sql, 'postgres'), statements[1]);
});

test('readsOnly and setsSession', () => {
  for (const sql of ['SELECT 1', 'SHOW TABLES', 'USE shop', '-- c\nWITH x AS (SELECT 1) SELECT * FROM x']) assert.ok(readsOnly(sql, 'mysql'), sql);
  for (const sql of ['SELECT 1 AS same, 1 AS same']) assert.ok(readsOnly(sql, 'postgres'), sql);
  for (const sql of ['UPDATE t SET a = 1', 'SET GLOBAL x = 1', 'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x',
    'SELECT * INTO backup FROM t', "CALL p('select')", 'SELECT user_side_effect()', 'SELECT count(*) FROM t', 'SELECT "count"(*) FROM t',
    'SELECT évil() FROM t', 'SELECT 1 IN (1)', 'SELECT * FROM t FOR UPDATE', "SELECT * FROM t WHERE x = '\\'"]) assert.ok(!readsOnly(sql, 'postgres'), sql);
  for (const [sql, dialect] of [
    ['/*! UPDATE t SET a = 1 */ SELECT * FROM t', 'mysql'], ['/*M!100100 UPDATE t SET a = 1 */ SELECT * FROM t', 'mariadb'],
    ["SELECT * FROM t /*M! INTO OUTFILE '/tmp/x' */", 'mysql'], // a MariaDB server saved as MySQL
  ] as const) {
    assert.ok(!readsOnly(sql, dialect), sql);
    assert.ok(!isSelect(sql, dialect), sql);
  }
  for (const sql of ['use shop', '/* c */ SET search_path TO a', 'RESET ALL']) assert.ok(setsSession(sql, 'postgres'), sql);
  for (const sql of ['BEGIN', 'START TRANSACTION', 'COMMIT', 'END', 'ROLLBACK', 'ABORT']) assert.ok(isTransactionControl(sql, 'postgres'), sql);
  for (const sql of ["COMMIT PREPARED 'g'", "ROLLBACK PREPARED 'g'"]) assert.ok(!isTransactionControl(sql, 'postgres'), sql);
  assert.ok(commitsTransaction('COMMIT', 'postgres'));
  assert.ok(commitsTransaction('END;', 'postgres'));
  assert.ok(!commitsTransaction('ROLLBACK', 'postgres'));
  assert.ok(commitsTransaction("PREPARE TRANSACTION 'x'", 'postgres'));
  assert.ok(!setsSession('BEGIN', 'postgres'));
  assert.ok(setsSession('COMMIT', 'postgres'));
  assert.ok(!setsSession('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'postgres'));
  assert.ok(!setsSession('SET LOCAL TRANSACTION READ ONLY', 'postgres'));
  assert.ok(setsSession('SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'postgres'));
  assert.ok(setsSession('SET LOCAL search_path TO a', 'postgres'));
  assert.ok(!setsSession("SELECT 'use x'", 'mysql'));
});

test('PostgreSQL session defaults are not transaction controls and require an affine session', () => {
  for (const sql of [
    'SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    'SET default_transaction_isolation = serializable',
    'SET SESSION default_transaction_read_only = on',
    "SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL 'sérializable' /* trailing */",
    'SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL sérializable -- trailing',
  ]) {
    assert.equal(isTransactionControl(sql, 'postgres'), false, sql);
    assert.equal(requiresPostgresSessionAffinity(sql), true, sql);
  }
  for (const sql of ['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'SET LOCAL TRANSACTION READ ONLY',
    'SET LOCAL search_path TO tenant', 'SET CONSTRAINTS ALL DEFERRED']) {
    assert.equal(requiresPostgresSessionAffinity(sql), false, sql);
  }
});

test('PostgreSQL backend-state commands require session affinity while transaction-local controls remain available', () => {
  for (const sql of [
    "PREPARE TRANSACTION 'fixture'", "COMMIT PREPARED 'fixture'", "ROLLBACK PREPARED 'fixture'",
    '/* review */ PREPARE fixture AS SELECT 1', 'EXECUTE fixture', 'DEALLOCATE ALL',
    'LISTEN fixture', 'UNLISTEN *', 'DECLARE fixture CURSOR WITH HOLD FOR SELECT 1', 'FETCH ALL FROM fixture',
    'MOVE 1 FROM fixture', 'CLOSE fixture', 'CREATE GLOBAL TEMPORARY TABLE fixture (id int)',
    'CREATE OR REPLACE TEMP VIEW fixture AS SELECT 1', 'SELECT 1 INTO TEMP TABLE fixture', 'EXPLAIN (ANALYZE, BUFFERS) EXECUTE fixture',
  ]) assert.equal(requiresPostgresSessionAffinity(sql), true, sql);
  for (const sql of ['BEGIN', 'COMMIT', 'ROLLBACK TO SAVEPOINT fixture', 'NOTIFY fixture', 'EXPLAIN SELECT execute FROM fixture',
    'SET LOCAL search_path TO fixture', 'SET CONSTRAINTS ALL DEFERRED']) {
    assert.equal(requiresPostgresSessionAffinity(sql), false, sql);
  }
});

test('encoding recovery is limited to a single PostgreSQL encoding command', () => {
  assert.equal(postgresEncodingCommand("/* restore */ SET SESSION client_encoding TO 'UTF8';"), 'restore');
  assert.equal(postgresEncodingCommand("SET LOCAL NAMES 'UTF-8'"), 'restore');
  assert.equal(postgresEncodingCommand('SHOW client_encoding'), 'show');
  for (const sql of ['SHOW search_path', 'SHOW client_encoding_extra', 'SET client_encoding TO DEFAULT',
    "SET client_encoding = 'UTF8'; SELECT 1", "SELECT 'SET client_encoding TO UTF8'"]) {
    assert.equal(postgresEncodingCommand(sql), undefined, sql);
  }
});

test('isEditableSelect proves a single table and simple columns', () => {
  for (const [sql, dialect] of [
    ['SELECT * FROM t', 'mysql'],
    ['SELECT * FROM t;', 'mysql'],
    ['SELECT id, name AS display FROM shop.t AS t WHERE id = 1 ORDER BY id LIMIT 5 OFFSET 1', 'postgres'],
    ['SELECT t.id, t.name FROM `shop`.`t` t LIMIT 1, 2', 'mysql'],
    ['SELECT "id" AS "identifier" FROM "shop"."t" FETCH FIRST 5 ROWS ONLY', 'postgres'],
  ] as const) assert.ok(isEditableSelect(sql, dialect), sql);
  assert.deepEqual(editableRelation('SELECT a.* FROM "Sales"."Orders" AS a WHERE a.id = 1 LIMIT 5', 'postgres'), { schema: 'Sales', table: 'Orders' });
  assert.deepEqual(editableRelation('SELECT * FROM Foo', 'postgres'), { table: 'foo' });
  assert.deepEqual(editableRelation('SELECT * FROM `s``x`.`t``y`', 'mysql'), { schema: 's`x', table: 't`y' });
  for (const [sql, dialect] of [
    ['WITH x AS (SELECT * FROM t) SELECT * FROM x', 'postgres'],
    ['SELECT * FROM t JOIN u ON t.id = u.id', 'mysql'],
    ['SELECT id, id AS other FROM t', 'postgres'],
    ['SELECT id AS same, name AS same FROM t', 'postgres'],
    ['SELECT id + 1 FROM t', 'postgres'],
    ['SELECT * FROM (SELECT * FROM t) x', 'postgres'],
    ['SELECT * FROM t UNION SELECT * FROM u', 'postgres'],
    ['SELECT id FROM t WHERE @@warning_count > 0', 'mysql'],
  ] as const) assert.ok(!isEditableSelect(sql, dialect), sql);
});

test('isSelect', () => {
  assert.ok(isSelect('/* c */ SELECT 1', 'mysql'));
  assert.ok(!isSelect('INSERT INTO t VALUES (1) RETURNING *', 'mysql'));
  assert.ok(!isSelect('SELECT * INTO backup FROM t', 'mysql'));
});

test('buildEdits: SQL, parameter order, composite key, validation', () => {
  const t = { schema: 's', table: 'we"ird', columns: ['a', 'b', 'name'], pk: ['a', 'b'], canDelete: true as const };
  const rows = [[1, 'x', 'old'], [2, 'y', 'gone'], [3, 'z', 'keep']];
  const q = (id: string) => `"${id.replace(/"/g, '""')}"`, ph = (i: number) => `$${i}`;
  const edits = buildEdits(t, rows, {
    updates: { 0: { 2: 'new', 1: null }, 1: { 2: 'ignored, row is deleted' } },
    inserts: [{ 0: '9', 2: 'nine' }],
    deletes: [1],
  }, q, ph);
  const lock = 'SELECT "a", "b", "name" FROM "s"."we""ird" WHERE "a" = $1 AND "b" = $2 LIMIT 2 FOR UPDATE';
  assert.deepEqual(edits, [
    { sql: 'DELETE FROM "s"."we""ird" WHERE "a" = $1 AND "b" = $2', params: [2, 'y'], delete: true, check: { sql: lock, params: [2, 'y'], row: rows[1] } },
    { sql: 'UPDATE "s"."we""ird" SET "b" = $1, "name" = $2 WHERE "a" = $3 AND "b" = $4', params: [null, 'new', 1, 'x'], check: { sql: lock, params: [1, 'x'], row: rows[0] } },
    { sql: 'INSERT INTO "s"."we""ird" ("a", "name") VALUES ($1, $2)', params: ['9', 'nine'] },
  ]);
  const none = { updates: {}, inserts: [], deletes: [] };
  assert.throws(() => buildEdits(t, rows, { ...none, deletes: [7] }, q, ph), /row/);
  assert.throws(() => buildEdits(t, rows, { ...none, updates: { 0: { 5: 'x' } } }, q, ph), /column/);
  assert.throws(() => buildEdits(t, rows, { ...none, inserts: [{ 0: 5 as never }] }, q, ph), /value/);
  // A new row left entirely at DEFAULT is refused, not silently dropped.
  assert.throws(() => buildEdits(t, rows, { ...none, inserts: [{}] }, q, ph), /no values/);
  const partial = { ...t, canDelete: undefined };
  assert.throws(() => buildEdits(partial, rows, { ...none, deletes: [1] }, q, ph), /every column/);
  assert.equal(buildEdits(partial, rows, { ...none, updates: { 0: { 2: 'new' } }, inserts: [{ 2: 'new' }] }, q, ph).length, 2);
  const [postgres] = buildEdits({ ...t, tableOid: 42 }, rows, { ...none, deletes: [1] }, q, ph);
  assert.equal(postgres.sql, 'DELETE FROM ONLY "s"."we""ird" WHERE "a" OPERATOR(pg_catalog.=) $1 AND "b" OPERATOR(pg_catalog.=) $2');
  assert.equal(postgres.check?.sql, lock.replaceAll(' = $', ' OPERATOR(pg_catalog.=) $').replace(' FROM ', ', tableoid FROM '));
  assert.deepEqual(postgres.check?.row, [2, 'y', 'gone', '42']);
  const [updatePostgres] = buildEdits({ ...t, tableOid: 42 }, rows, { ...none, updates: { 0: { 2: 'new' } } }, q, ph);
  assert.equal(updatePostgres.sql, 'UPDATE ONLY "s"."we""ird" SET "name" = $1 WHERE "a" OPERATOR(pg_catalog.=) $2 AND "b" OPERATOR(pg_catalog.=) $3');
  assert.equal(updatePostgres.check?.sql, postgres.check?.sql);
  assert.deepEqual(updatePostgres.check?.row, [1, 'x', 'old', '42']);
});

test('show and toCsv', () => {
  assert.equal(show(null), null);
  assert.equal(show(Buffer.from([1, 255])), '0x01ff');
  assert.equal(show(Buffer.alloc(100)), 'BLOB (100 bytes)');
  assert.equal(show({ a: 1 }), '{"a":1}');
  assert.equal(show(42n), '42');
  assert.equal(toCsv([['id', 'note'], ['1', 'say "hi", ok'], ['2', null], ['3', 'two\nlines']]),
    'id,note\r\n1,"say ""hi"", ok"\r\n2,\r\n3,"two\nlines"');
  assert.equal(toCsv([[null, '', 'x']]), ',"",x');
  assert.equal(toCsv([['=1+1', '-5', '-1+cmd|x', '@SUM(A1)', '+1.5e3', 'a=b']]), "'=1+1,-5,'-1+cmd|x,'@SUM(A1),+1.5e3,a=b");
  assert.equal(toCsv([["  =1+1", " \t@A1", "\n +A1", "  -5", "  Alice", "\tplain", "\rplain"]]),
    "'  =1+1,' \t'@A1,\"'\n +A1\",  -5,  Alice,'\tplain,\"'\rplain\"");
  // Leading control characters cannot hide a formula; numbers after them stay as they are.
  assert.equal(toCsv([['\x00=HYPERLINK(B2)', ' \x08@A1', '\x1f-5', 'a;\x01+A1']]), "'\x00=HYPERLINK(B2),' \x08@A1,\x1f-5,a;'\x01+A1");
  // A spreadsheet that splits on `;` or tab starts a cell after each of them; numbers stay as they are.
  assert.equal(toCsv([['Ann;=WEBSERVICE(B2);x', 'Bob\t=HYPERLINK(B2)', 'a;-5;+1']]), "Ann;'=WEBSERVICE(B2);x,Bob\t'=HYPERLINK(B2),a;-5;+1");
  // A long signed run of digits that is not a number must not backtrack for minutes.
  const started = Date.now();
  toCsv([['-' + '9'.repeat(200_000) + ' units']]);
  assert.ok(Date.now() - started < 1000);
});

test('a CSV export cannot start with a sep= line that picks a delimiter the formula guard ignores', () => {
  assert.equal(toCsv([['sep=|'], ['a|=1+1']]), '"sep=|"\r\na|=1+1');
  assert.equal(toCsv([['SEP=#', 'b']]), '"SEP=#",b');
  assert.equal(toCsv([['id'], ['sep=|']]), 'id\r\nsep=|');
});

test('a PostgreSQL dollar-quote tag with a lone surrogate or U+FFFD is uncertain: the driver sends both as U+FFFD', () => {
  const call = 'SELECT $\uFFFD$ $\uD800$, public.bump() AS x, $\uD800$ $\uFFFD$';
  const cte = 'WITH x AS (SELECT $\uFFFD$ $\uD800$), d AS (DELETE FROM public.t RETURNING 1), y AS (SELECT $\uD800$ $\uFFFD$) SELECT 1 AS v';
  assert.equal(readsOnly(call, 'postgres'), false);
  assert.equal(requiresProductionConfirmation(call, 'postgres'), true);
  assert.match(highRiskReason(cte, 'postgres') ?? '', /DELETE/);
  // A well-formed surrogate pair is sent as its own bytes.
  assert.equal(requiresProductionConfirmation('SELECT $\u{1F600}$ x $\u{1F600}$', 'postgres'), false);
});

test('production PostgreSQL confirms relations, casts and operator expressions', () => {
  for (const sql of ['SELECT * FROM t', 'SELECT 1::some_type', 'SELECT 1 + 2', 'SELECT 1 WHERE TRUE', 'TABLE t', 'WITH q AS (SELECT 1) SELECT * FROM q']) {
    assert.equal(requiresProductionConfirmation(sql, 'postgres'), true, sql);
  }
  for (const sql of ["SELECT 1, 'value' AS note, TRUE, NULL;", 'SHOW search_path']) {
    assert.equal(requiresProductionConfirmation(sql, 'postgres'), false, sql);
  }
});

test('MySQL-family production distinguishes implicit commits from temporary table exceptions', () => {
  for (const engine of ['mysql', 'mariadb'] as const) {
    for (const sql of ['/* comment */ ALTER TABLE orders ADD COLUMN note TEXT', 'CREATE TABLE orders (id INT)',
      'TRUNCATE TABLE temp_orders', 'CREATE INDEX k ON temp_orders(id)', 'START TRANSACTION', 'UNLOCK TABLES',
      'EXECUTE maintenance', 'CALL update_catalog()', 'BEGIN NOT ATOMIC ALTER TABLE t ADD note TEXT; END',
      'SET @@autocommit = 1', 'SET @@SESSION.autocommit := 0 + 1', 'SET @x = 0, autocommit = TRUE']) {
      assert.equal(mayImplicitlyCommit(sql, engine), true, sql);
    }
    for (const sql of ['CREATE TEMPORARY TABLE temp_orders (id INT)', 'DROP TEMPORARY TABLE IF EXISTS temp_orders',
      'SET @@GLOBAL.autocommit = 1', 'SET @autocommit = 1', 'SET @@autocommit = 0, @x = 1', 'SET autocommit = OFF',
      'UPDATE orders SET note = NULL', 'RESET PERSIST', 'COMMIT']) {
      assert.equal(mayImplicitlyCommit(sql, engine), false, sql);
    }
  }
  assert.equal(mayImplicitlyCommit('CREATE OR REPLACE TEMPORARY TABLE temp_orders (id INT)', 'mariadb'), false);
  assert.equal(mayImplicitlyCommit("CREATE FUNCTION lookup_id RETURNS INTEGER SONAME 'fixture.so';", 'mariadb'), false);
  assert.equal(mayImplicitlyCommit('LOAD DATA INFILE \'fixture.txt\' INTO TABLE orders', 'mysql'), true);
  assert.equal(mayImplicitlyCommit('LOAD DATA INFILE \'fixture.txt\' INTO TABLE orders', 'mariadb'), false);
  assert.equal(mayImplicitlyCommit('ALTER TABLE orders ADD COLUMN note TEXT', 'postgres'), false);
});

test('high-risk statements: UPDATE or DELETE without a top-level WHERE, TRUNCATE, DROP, and SQL that cannot be checked', () => {
  const updateAll = 'This UPDATE has no WHERE clause and can change every row.';
  const deleteAll = 'This DELETE has no WHERE clause and can delete every row.';
  const drop = 'DROP permanently removes database objects and any data in them.';
  const unchecked = 'This SQL could not be fully checked and may run UPDATE, DELETE, TRUNCATE or DROP.';
  const check = (dialect: Dialect, cases: [string, string | undefined][]) => {
    for (const [sql, reason] of cases) assert.equal(highRiskReason(sql, dialect), reason, `${dialect}: ${sql}`);
  };
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) check(dialect, [
    ['DELETE FROM orders', deleteAll], ['/* tidy */ delete from orders limit 10;', deleteAll],
    ['UPDATE orders SET fee = (SELECT fee FROM fees WHERE id = 1)', updateAll],
    ['DELETE FROM orders WHERE id IN (SELECT id FROM old)', undefined], ['UPDATE orders SET fee = 5 WHERE id = 1 LIMIT 1', undefined],
    ['WITH old AS (SELECT id FROM orders WHERE id < 5) DELETE FROM orders', deleteAll],
    ['WITH old AS (SELECT id FROM orders) UPDATE orders SET fee = 5 WHERE id IN (SELECT id FROM old)', undefined],
    ['EXPLAIN DELETE FROM orders', undefined], ['EXPLAIN ANALYZE DELETE FROM orders', deleteAll],
    ['TRUNCATE TABLE orders', 'TRUNCATE deletes every row.'], ['DROP TABLE orders', drop], ['drop database shop', drop],
    ['SELECT * FROM orders FOR UPDATE', undefined], ["SELECT 'DELETE FROM orders'", undefined], ['-- DROP TABLE orders\nSELECT 1', undefined],
    ['SELECT TRUNCATE(1.5, 0)', undefined], ['INSERT INTO orders VALUES (1)', undefined], ['SELECT 1; SELECT 2', undefined],
    ['DELETE FROM orders WHERE id = 1; SELECT 1', unchecked],
    // With backslash escapes off, the string ends early and the WHERE is real; with them on, it is inside the string.
    ["UPDATE orders SET note = 'a\\' WHERE id = 1 -- '", unchecked],
  ]);
  for (const dialect of ['mysql', 'mariadb'] as const) check(dialect, [
    ['UPDATE orders o JOIN customers c ON c.id = o.customer_id SET o.fee = 5', updateAll],
    ['UPDATE orders o, customers c SET o.fee = 5 WHERE c.id = o.customer_id', undefined],
    ['DELETE o FROM orders o JOIN customers c ON c.id = o.customer_id', deleteAll],
    ['DELETE FROM o USING orders o JOIN customers c WHERE c.id = o.customer_id', undefined],
    ['INSERT INTO orders VALUES (1) ON DUPLICATE KEY UPDATE fee = 5', undefined],
    ['DROP TEMPORARY TABLE IF EXISTS scratch', undefined], ['ANALYZE DELETE FROM orders', deleteAll],
    ['/*!50000 DROP TABLE orders */', unchecked], ['SELECT /*! SQL_NO_CACHE */ 1', undefined],
  ]);
  check('postgres', [
    ['UPDATE orders SET fee = f.fee FROM fees f', updateAll], ['UPDATE orders SET fee = f.fee FROM fees f WHERE f.id = orders.fee_id', undefined],
    ['DELETE FROM orders USING old', deleteAll], ['DELETE FROM orders USING old WHERE old.id = orders.id', undefined],
    ['WITH gone AS (DELETE FROM orders RETURNING *) SELECT * FROM gone WHERE id = 1', deleteAll],
    ['WITH gone AS (DELETE FROM orders WHERE id = 1 RETURNING *) SELECT * FROM gone', undefined],
    ['INSERT INTO orders VALUES (1) ON CONFLICT (id) DO UPDATE SET fee = 5', undefined],
    ['EXPLAIN (ANALYZE) UPDATE orders SET fee = 5', updateAll], ['DROP TABLE pg_temp.scratch', drop],
  ]);
});

test('a WHERE that does not depend on the row, ALTER TABLE that discards data, and indirect SQL are high-risk', () => {
  const always = (verb: string, effect: string) => `This ${verb} has a WHERE condition that does not depend on the row and can ${effect} every row.`;
  const alter = 'This ALTER TABLE drops columns, partitions or other stored data and can permanently remove it.';
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) {
    for (const where of ['1 = 1', 'TRUE', '(1 = 1)', "'a' = 'a'", 'NOT 1 = 0', '1 BETWEEN 0 AND 2', 'RANDOM() < 2', 'id = id', 'orders.id = orders.id',
      'id = 5 OR 1 = 1', '(id = 5 OR (2 > 1))', 'id = 5 AND 1 = 1 OR TRUE', '1 = 1 ORDER BY id LIMIT 10', '1 = 1;']) {
      assert.equal(highRiskReason(`DELETE FROM orders WHERE ${where}`, dialect), always('DELETE', 'delete'), `${dialect}: ${where}`);
      assert.equal(highRiskReason(`UPDATE orders SET fee = 5 WHERE ${where}`, dialect), always('UPDATE', 'change'), `${dialect}: ${where}`);
    }
    for (const where of ['id = 5', '1 = 1 AND id = 5', 'id BETWEEN 1 AND 5', 'id = 5 OR fee = 2', 'id IN (1, 2)', 'LOWER(name) = LOWER(note)', 'paid', 'orders.id = old.id',
      'EXISTS (SELECT 1 FROM old WHERE old.id = orders.id)', 'id IS NOT NULL', 'id > 0']) {
      assert.equal(highRiskReason(`DELETE FROM orders WHERE ${where}`, dialect), undefined, `${dialect}: ${where}`);
    }
    for (const action of ['DROP COLUMN note', 'DROP note', 'ADD paid INT, DROP COLUMN note', 'DROP CONSTRAINT fee_check, DROP COLUMN fee']) {
      assert.equal(highRiskReason(`ALTER TABLE shop.orders ${action}`, dialect), alter, `${dialect}: ${action}`);
    }
    for (const action of ['ADD COLUMN note TEXT', 'DROP CONSTRAINT fee_check', 'ALTER COLUMN note DROP DEFAULT', 'ALTER note DROP DEFAULT', 'RENAME TO archive']) {
      assert.equal(highRiskReason(`ALTER TABLE orders ${action}`, dialect), undefined, `${dialect}: ${action}`);
    }
    assert.equal(highRiskReason('CALL purge_orders()', dialect), 'CALL runs SQL that is not checked here and can change or delete data.');
    assert.equal(highRiskReason('EXECUTE purge', dialect), 'EXECUTE runs SQL that is not checked here and can change or delete data.');
  }
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const where of ['@all = 1', 'id = 5 || 1', '1 && 1']) {
      assert.equal(highRiskReason(`DELETE FROM orders WHERE ${where}`, dialect), always('DELETE', 'delete'), where);
    }
    for (const action of ['DROP PARTITION p0', 'TRUNCATE PARTITION p0', 'DISCARD TABLESPACE', 'DROP `key`']) {
      assert.equal(highRiskReason(`ALTER TABLE orders ${action}`, dialect), alter, action);
    }
    for (const action of ['DROP INDEX fee_idx', 'DROP KEY fee_idx', 'DROP PRIMARY KEY', 'DROP FOREIGN KEY customer_fk']) {
      assert.equal(highRiskReason(`ALTER TABLE orders ${action}`, dialect), undefined, action);
    }
    assert.equal(highRiskReason('DO SLEEP(1)', dialect), undefined);
  }
  assert.equal(highRiskReason("DELETE FROM orders WHERE name || 'x' = 'ax'", 'postgres'), undefined);
  assert.match(highRiskReason('DO $$ BEGIN DELETE FROM orders; END $$', 'postgres') ?? '', /^DO runs SQL/);
});

test('MySQL-family writes that commit on their own are told apart from reads and from SQL a transaction cannot hold', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const sql of ['UPDATE t SET a = 1', '/* note */ -- more\nDELETE FROM t', 'INSERT INTO t VALUES (1)', 'REPLACE INTO t VALUES (1)', "LOAD DATA INFILE 'x' INTO TABLE t",
      'WITH q AS (SELECT 1) DELETE FROM t', '/*!50000 DELETE FROM t */', '/*M!100000 UPDATE t SET a = 1 */', 'DELETE /*+ NO_ICP(t) */ FROM t', "INSERT INTO t VALUES ('it\\'s')",
      'SET STATEMENT max_statement_time=1 FOR UPDATE t SET a = 1']) assert.equal(mysqlAutocommitWrite(sql, dialect), true, sql);
    for (const sql of ['SELECT * FROM t', "WITH q AS (SELECT 1 AS a) SELECT REPLACE(a, '1', '2') FROM q", 'WITH q AS (SELECT 1) SELECT * FROM q FOR UPDATE', 'EXPLAIN DELETE FROM t', 'CALL p()',
      'ALTER TABLE t ADD a INT', 'CREATE TABLE t (a TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) /*!50100 ENGINE=InnoDB */', '/*!40101 SET NAMES utf8mb4 */', 'START TRANSACTION', 'COMMIT', 'ROLLBACK', '']) {
      assert.equal(mysqlAutocommitWrite(sql, dialect), false, sql);
    }
  }
  assert.equal(mysqlAutocommitWrite('DELETE FROM t', 'postgres'), false);
});

test('MariaDB SET STATEMENT ... FOR and ANALYZE FORMAT=... are classified by the statement they run', () => {
  const deleteAll = 'This DELETE has no WHERE clause and can delete every row.';
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const [sql, reason] of [
      ['SET STATEMENT max_statement_time=0 FOR DELETE FROM orders', deleteAll],
      ['SET STATEMENT max_statement_time=0 FOR UPDATE orders SET fee = 0', 'This UPDATE has no WHERE clause and can change every row.'],
      ['SET STATEMENT max_statement_time=0 FOR DROP TABLE orders', 'DROP permanently removes database objects and any data in them.'],
      ['SET STATEMENT max_statement_time=0, lock_wait_timeout=5 FOR TRUNCATE TABLE orders', 'TRUNCATE deletes every row.'],
      ['ANALYZE FORMAT=JSON DELETE FROM orders', deleteAll],
      ['SET STATEMENT max_statement_time=0 FOR DELETE FROM orders WHERE id = 1', undefined],
      ['SET STATEMENT max_statement_time=0 FOR SELECT * FROM orders FOR UPDATE', undefined],
      ['SET STATEMENT max_statement_time=0 FOR DROP TEMPORARY TABLE scratch', undefined],
      ['EXPLAIN FORMAT=JSON DELETE FROM orders', undefined], ['ANALYZE TABLE orders', undefined],
    ] as const) assert.equal(highRiskReason(sql, dialect), reason, sql);
    for (const sql of ['SET STATEMENT lock_wait_timeout=5 FOR ALTER TABLE orders ADD note TEXT', 'SET STATEMENT max_statement_time=0 FOR DROP TABLE orders']) {
      assert.equal(mayImplicitlyCommit(sql, dialect), true, sql);
    }
    assert.equal(mayImplicitlyCommit('SET STATEMENT max_statement_time=0 FOR SELECT 1', dialect), false);
    for (const sql of ['SET STATEMENT max_statement_time=0 FOR UPDATE orders SET fee = 5', 'ANALYZE FORMAT=JSON UPDATE orders SET fee = 5', 'ANALYZE DELETE FROM orders',
      'SET STATEMENT max_statement_time=0 FOR SELECT * FROM orders', 'ANALYZE FORMAT=JSON SELECT * FROM orders']) {
      assert.equal(mayWriteNontransactionally(sql, dialect), true, sql);
    }
    assert.equal(mayWriteNontransactionally('ANALYZE TABLE orders', dialect), false);
  }
});

test('a versioned comment whose keyword is glued to its version digits is still high-risk', () => {
  const unchecked = 'This SQL could not be fully checked and may run UPDATE, DELETE, TRUNCATE or DROP.';
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const sql of ['/*!50000DROP TABLE orders*/', '/*!50000DELETE FROM orders*/', '/*!50000TRUNCATE orders*/',
      '/*!50000UPDATE orders SET fee = 5*/', '/*M!100000DROP TABLE orders*/']) {
      assert.equal(highRiskReason(sql, dialect), unchecked, sql);
    }
    assert.equal(highRiskReason('SELECT /*!50000SQL_NO_CACHE*/ 1', dialect), undefined);
  }
});

test('production reviews optimizer hints while ordinary SQL comments remain harmless', () => {
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) {
    assert.ok(requiresProductionConfirmation('SELECT /*+ MAX_EXECUTION_TIME(1000) */ 1', dialect));
    assert.ok(!requiresProductionConfirmation('SELECT /* diagnostic */ 1', dialect));
  }
});

test('production MySQL and MariaDB confirm and track partial effects for unverified reads', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const sql of ['SELECT * FROM v', 'SELECT id FROM shop.v LIMIT 1000', 'WITH q AS (SELECT * FROM v) SELECT * FROM q',
      'WITH ids AS (SELECT 1) SELECT * FROM ids FOR UPDATE', 'TABLE shop.v', '(SELECT * FROM shop.v)', 'VALUES ROW(f())',
      'SELECT shop.visit()', 'EXPLAIN ANALYZE SELECT * FROM shop.v', 'SHOW DATABASES WHERE @x := 1', 'SELECT @x := 1']) {
      assert.ok(requiresProductionConfirmation(sql, dialect), sql);
      assert.ok(mayWriteNontransactionally(sql, dialect), sql);
    }
    for (const sql of ["SELECT 1, 'value' AS note, TRUE, NULL;", 'SHOW WARNINGS', 'SHOW STATUS', 'USE shop']) {
      assert.ok(!requiresProductionConfirmation(sql, dialect), sql);
      assert.ok(!mayWriteNontransactionally(sql, dialect), sql);
    }
  }
  assert.ok(!mayWriteNontransactionally('SELECT * FROM v', 'postgres'));
});

test('only full non-chaining PostgreSQL transaction endings qualify for bound session recovery', () => {
  for (const sql of ['COMMIT', 'END WORK;', 'ROLLBACK TRANSACTION AND NO CHAIN', '-- local\nABORT']) assert.ok(endsPostgresTransaction(sql), sql);
  for (const sql of ['COMMIT AND CHAIN', 'SAVEPOINT s', 'ROLLBACK TO s', "ROLLBACK PREPARED 't'", 'COMMIT; SELECT 1']) assert.ok(!endsPostgresTransaction(sql), sql);
});

test('table locks that outlive their statement are recognised', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const [sql, expected] of [
      ['LOCK TABLES t WRITE', 'tables'], ['/* note */ lock table `t` READ, u AS x WRITE;', 'tables'],
      ['FLUSH TABLES WITH READ LOCK', 'global'], ['FLUSH NO_WRITE_TO_BINLOG TABLES WITH READ LOCK;', 'global'], ['FLUSH LOCAL TABLE WITH READ LOCK', 'global'],
      ['FLUSH TABLES t, `with` WITH READ LOCK', 'tables'], ['FLUSH TABLES t FOR EXPORT', 'tables'],
      ['UNLOCK TABLES', 'released'], ['-- done\nunlock table;', 'released'],
      ['FLUSH TABLES', undefined], ['FLUSH TABLES t', undefined], ['FLUSH PRIVILEGES', undefined], ['LOCK INSTANCE FOR BACKUP', undefined],
      ["SELECT 'LOCK TABLES t WRITE'", undefined], ['COMMIT', undefined],
    ] as const) assert.equal(mysqlTableLock(sql, dialect), expected, sql);
  }
  assert.equal(mysqlTableLock('LOCK TABLE t', 'postgres'), undefined);
});

test('statements that leave a named lock or similar on their session are recognised', () => {
  for (const sql of ["SELECT GET_LOCK('job', 10)", "DO get_lock ('job', 10)", 'HANDLER t OPEN', "XA START 'x'", 'LOCK INSTANCE FOR BACKUP', 'BACKUP STAGE START',
    "/*!50000 SELECT GET_LOCK('job', 10) */"]) assert.ok(holdsSession(sql, 'mysql'), sql);
  for (const sql of ["SELECT 'GET_LOCK(1)'", 'SELECT get_lock FROM t', 'LOCK TABLES t WRITE', 'SELECT * FROM t', 'DELETE FROM t WHERE id = 1']) assert.ok(!holdsSession(sql, 'mysql'), sql);
  for (const sql of ['SELECT pg_advisory_lock(1)', 'SELECT pg_catalog.pg_try_advisory_lock_shared(1)', 'LISTEN jobs']) assert.ok(holdsSession(sql, 'postgres'), sql);
  for (const sql of ['SELECT pg_advisory_xact_lock(1)', 'SELECT 1', 'NOTIFY jobs']) assert.ok(!holdsSession(sql, 'postgres'), sql);
});
