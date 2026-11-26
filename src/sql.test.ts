import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitStatements, splitForExecution, statementAt, uncertainSplit, triggerSqlPreview, isSelect, isEditableSelect, editableRelation, isTransactionControl, commitsTransaction, postgresEncodingCommand,
  endsPostgresTransaction, readsOnly, requiresProductionConfirmation, setsSession, selectFrom, buildEdits, show, toCsv, queryMarkerScan } from './sql.ts';
import type { Dialect } from './sql.ts';

const texts = (sql: string, d: Dialect) => splitStatements(sql, d).map(s => s.text);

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
  assert.ok(setsSession('SET LOCAL search_path TO a', 'postgres'));
  assert.ok(!setsSession("SELECT 'use x'", 'mysql'));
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

test('production PostgreSQL confirms relations, casts and operator expressions', () => {
  for (const sql of ['SELECT * FROM t', 'SELECT 1::some_type', 'SELECT 1 + 2', 'SELECT 1 WHERE TRUE', 'TABLE t', 'WITH q AS (SELECT 1) SELECT * FROM q']) {
    assert.equal(requiresProductionConfirmation(sql, 'postgres'), true, sql);
  }
  for (const sql of ["SELECT 1, 'value' AS note, TRUE, NULL;", 'SHOW search_path']) {
    assert.equal(requiresProductionConfirmation(sql, 'postgres'), false, sql);
  }
});

test('production reviews optimizer hints while ordinary SQL comments remain harmless', () => {
  for (const dialect of ['mysql', 'mariadb', 'postgres'] as const) {
    assert.ok(requiresProductionConfirmation('SELECT /*+ MAX_EXECUTION_TIME(1000) */ 1', dialect));
    assert.ok(!requiresProductionConfirmation('SELECT /* diagnostic */ 1', dialect));
  }
});

test('production MySQL and MariaDB confirm relation queries whose effects are unknown', () => {
  for (const dialect of ['mysql', 'mariadb'] as const) {
    for (const sql of ['SELECT * FROM v', 'SELECT id FROM shop.v LIMIT 1000', 'WITH q AS (SELECT 1) SELECT * FROM q',
      'SHOW DATABASES WHERE @x := 1', 'SELECT @x := 1']) {
      assert.ok(requiresProductionConfirmation(sql, dialect), sql);
    }
    for (const sql of ["SELECT 1, 'value' AS note, TRUE, NULL;", 'SHOW WARNINGS', 'USE shop']) {
      assert.ok(!requiresProductionConfirmation(sql, dialect), sql);
    }
  }
});

test('only full non-chaining PostgreSQL transaction endings qualify for bound session recovery', () => {
  for (const sql of ['COMMIT', 'END WORK;', 'ROLLBACK TRANSACTION AND NO CHAIN', '-- local\nABORT']) assert.ok(endsPostgresTransaction(sql), sql);
  for (const sql of ['COMMIT AND CHAIN', 'SAVEPOINT s', 'ROLLBACK TO s', "ROLLBACK PREPARED 't'", 'COMMIT; SELECT 1']) assert.ok(!endsPostgresTransaction(sql), sql);
});
