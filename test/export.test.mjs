/**
 * test/export.test.mjs — проверки lib/export.mjs (раздел 3 контракта).
 *
 * Мини-DDL повторяет схему после миграции v1: people(phone,payout), leads(created_at),
 * finance(level,base,created_at,paid_at), payouts, exports. Модуль обязан работать
 * с любой базой, поэтому схему создаём сами и не зависим от lib/db.mjs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  COLUMNS,
  buildExport,
  csvField,
  exportFileName,
  markExported,
  maskPhone,
  maskRequisites,
  monthStart
} from '../lib/export.mjs';

const NOW = new Date('2026-12-14T12:00:00.000Z'); // 15:00 МСК, 14 декабря 2026
const TZ = 'Europe/Moscow';

const run = (db, sql, ...args) => db.prepare(sql).run(...args);
const get = (db, sql, ...args) => db.prepare(sql).get(...args);

// ---------------------------------------------------------------------------
// Фикстура
// ---------------------------------------------------------------------------

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE people(id INTEGER PRIMARY KEY, tg INTEGER, name TEXT NOT NULL, ref INTEGER, created TEXT, phone TEXT, payout TEXT, registered_at TEXT);
    CREATE TABLE leads(id INTEGER PRIMARY KEY, partner INTEGER NOT NULL, tg INTEGER, name TEXT NOT NULL, username TEXT, comment TEXT, status TEXT, created_at TEXT);
    CREATE TABLE finance(lead INTEGER NOT NULL, amount INTEGER NOT NULL, paid INTEGER DEFAULT 0, paid_amount INTEGER DEFAULT 0, created_at TEXT, paid_at TEXT, level INTEGER NOT NULL DEFAULT 1, operation_key TEXT, base INTEGER);
    CREATE TABLE payouts(id INTEGER PRIMARY KEY, lead INTEGER, partner INTEGER, amount INTEGER NOT NULL, level INTEGER NOT NULL DEFAULT 1, operation_key TEXT, paid_at TEXT);
    CREATE TABLE exports(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, period_from TEXT, period_to TEXT, rows INTEGER, file TEXT, created_at TEXT);
  `);
  return db;
}

function seeded() {
  const db = makeDb();

  const person = (id, name, ref, phone, payout) =>
    run(db, 'INSERT INTO people(id,tg,name,ref,phone,payout) VALUES(?,?,?,?,?,?)', id, 1000 + id, name, ref, phone, payout);
  person(100, 'Иван Петров', 99, '+7 999 123-45-67', '4276 1234 5678 9012');
  person(99, 'Пётр Сидоров', null, '+7 916 000-11-22', '5486 7300 1234 5678');
  person(101, 'Ольга', 100, null, null);

  const lead = (id, partner, name, created, comment) =>
    run(db, 'INSERT INTO leads(id,partner,tg,name,comment,created_at) VALUES(?,?,?,?,?,?)', id, partner, 2000 + id, name, comment, created);
  lead(1, 100, 'Ученик А', '2026-12-05T09:00:00.000Z', 'ЕГЭ, 11 класс');
  lead(2, 100, '=1+1', '2026-12-06T09:00:00.000Z', 'формула в имени');
  lead(3, 100, 'Ученик С', null, 'старая заявка без даты');
  lead(4, 100, 'Ученик D', '2026-11-30T22:00:00.000Z', '1 декабря 01:00 МСК');
  lead(5, 101, 'Ученик E', '2026-11-30T20:00:00.000Z', '30 ноября 23:00 МСК');

  const finance = (leadId, amount, level, created, paid, paidAmount, paidAt, base) =>
    run(db, 
      'INSERT INTO finance(lead,amount,paid,paid_amount,created_at,paid_at,level,operation_key,base) VALUES(?,?,?,?,?,?,?,?,?)',
      leadId, amount, paid, paidAmount, created, paidAt, level, `op:${leadId}:${level}`, base
    );
  // заявка 1: 20 % владельцу (400) и 5 % пригласившему (20), выплачено
  finance(1, 400, 1, '2026-12-05T09:30:00.000Z', 1, 400, '2026-12-10T10:00:00.000Z', 2000);
  finance(1, 20, 2, '2026-12-05T09:30:00.000Z', 1, 20, '2026-12-10T10:00:00.000Z', 2000);
  // заявка 2: начислено, не выплачено
  finance(2, 400, 1, '2026-12-06T10:00:00.000Z', 0, 0, null, 2000);
  // заявка 3: без даты — только в полную выгрузку
  finance(3, 200, 1, null, 0, 0, null, 1000);
  // заявка 4: 1 декабря по Москве
  finance(4, 100, 1, '2026-11-30T22:30:00.000Z', 0, 0, null, 500);
  // заявка 5: 30 ноября по Москве
  finance(5, 100, 1, '2026-11-30T20:30:00.000Z', 0, 0, null, 500);

  const payout = (leadId, partnerId, amount, level, paidAt) =>
    run(db, 'INSERT INTO payouts(lead,partner,amount,level,operation_key,paid_at) VALUES(?,?,?,?,?,?)', leadId, partnerId, amount, level, `pay:${leadId}:${level}`, paidAt);
  payout(1, 100, 400, 1, '2026-12-10T10:00:00.000Z');
  payout(1, 99, 20, 2, '2026-12-10T10:00:00.000Z');

  return db;
}

/** Минимальный CSV-парсер: BOM, CRLF, ';', удвоенные кавычки. */
function parseCsv(text) {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (quoted) {
      if (char === '"' && body[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ';') { row.push(field); field = ''; }
    else if (char === '\r' && body[i + 1] === '\n') { row.push(field); rows.push(row); row = []; field = ''; i += 1; }
    else if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += char;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

const body = result => parseCsv(result.csv).slice(1);
const column = (row, index) => row[index];

// ---------------------------------------------------------------------------
// Формат CSV
// ---------------------------------------------------------------------------

test('CSV: UTF-8 BOM, CRLF, разделитель ; и заголовок из контракта', () => {
  const db = seeded();
  const result = buildExport({ db, mode: 'full', now: NOW });

  assert.equal(result.csv.charCodeAt(0), 0xfeff, 'первый символ — BOM');
  assert.deepEqual([...Buffer.from(result.csv).subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM — три байта EF BB BF');
  assert.ok(result.csv.includes('\r\n'), 'переводы строк CRLF');
  assert.ok(!/[^\r]\n/.test(result.csv), 'одиночных \\n нет');
  assert.ok(result.csv.endsWith('\r\n'));

  const parsed = parseCsv(result.csv);
  assert.deepEqual(parsed[0], COLUMNS, 'заголовок совпадает с COLUMNS');
  assert.equal(COLUMNS.join(';'), 'участник;имя;телефон;реквизиты;заявка;ученик;база;начислено20;начислено5;выплачено;дата_выплаты');
  assert.equal(parsed.length, result.rows + 1, 'каждая строка парсится обратно');
  assert.ok(parsed.every(row => row.length === COLUMNS.length), 'во всех строках 11 колонок');
});

test('CSV: маскирование телефона и реквизитов, защита от формул', () => {
  const db = seeded();
  const result = buildExport({ db, mode: 'full', now: NOW });
  const rows = body(result);

  const ivan = rows.find(row => column(row, 0) === '100' && column(row, 4) === '1');
  assert.ok(ivan, 'строка Ивана по заявке 1 есть');
  assert.equal(column(ivan, 2), "'+7 999 ***-**-67", 'телефон замаскирован (префикс + даёт апостроф)');
  assert.equal(column(ivan, 3), '4276 **** **** 9012', 'реквизиты замаскированы');
  assert.ok(!result.csv.includes('123-45-67'), 'полного телефона в файле нет');
  assert.ok(!result.csv.includes('4276 1234 5678 9012'), 'полных реквизитов в файле нет');
  assert.ok(!result.csv.includes('999 123'), 'середина номера скрыта');

  const formula = rows.find(row => column(row, 4) === '2');
  assert.equal(column(formula, 5), "'=1+1", 'формула =1+1 экранирована апострофом');

  assert.equal(maskPhone('+7 999 123-45-67'), '+7 999 ***-**-67');
  assert.equal(maskRequisites('4276 1234 5678 9012'), '4276 **** **** 9012');
  assert.equal(maskPhone(null), '');
  assert.equal(maskRequisites(''), '');

  assert.equal(csvField('=1+1'), "'=1+1");
  assert.equal(csvField('+7 999'), "'+7 999");
  assert.equal(csvField('-10'), "'-10");
  assert.equal(csvField('@user'), "'@user");
  assert.equal(csvField('\tстрока'), '"\'\tстрока"');
  assert.equal(csvField('a;b'), '"a;b"');
  assert.equal(csvField('say "hi"'), '"say ""hi"""');
  assert.equal(csvField(400), '400', 'числа не экранируются');
  assert.equal(csvField(null), '');
});

// ---------------------------------------------------------------------------
// Режимы
// ---------------------------------------------------------------------------

test('full: включает все строки, заявки без даты — с пустой датой выплаты', () => {
  const db = seeded();
  const result = buildExport({ db, mode: 'full', now: NOW });
  assert.equal(result.rows, 6, '99:1, 100:1, 100:2, 100:3, 100:4, 101:5');

  const rows = body(result);
  const undated = rows.find(row => column(row, 4) === '3');
  assert.ok(undated, 'заявка без created_at попала в полную выгрузку');
  assert.equal(column(undated, 10), '', 'дата выплаты пустая');
  assert.equal(column(undated, 7), '200', 'начислено20 = 200');

  const level2 = rows.find(row => column(row, 0) === '99');
  assert.equal(column(level2, 8), '20', 'начислено5 = 20');
  assert.equal(column(level2, 7), '', '20 % у пригласившего нет');
  assert.equal(column(level2, 9), '20', 'выплачено 20');
  assert.equal(column(level2, 10), '10.12.2026 13:00', 'дата выплаты в Europe/Moscow');

  const ivan = rows.find(row => column(row, 0) === '100' && column(row, 4) === '1');
  assert.equal(column(ivan, 6), '2000', 'база — стоимость урока');
  assert.equal(column(ivan, 7), '400', 'начислено20 = 400');
  assert.equal(column(ivan, 8), '', 'начислено5 пусто');
  assert.equal(column(ivan, 9), '400', 'выплачено 400');

  const unpaid = rows.find(row => column(row, 4) === '2');
  assert.equal(column(unpaid, 9), '0', 'невыплаченная строка — 0');
  assert.equal(column(unpaid, 10), '', 'дата пустая');
});

test('month: границы месяца по Europe/Moscow, записи без даты исключены', () => {
  const db = seeded();
  const result = buildExport({ db, mode: 'month', now: NOW });

  assert.equal(result.periodFrom, '2026-11-30T21:00:00.000Z', 'начало месяца = 1 декабря 00:00 МСК');
  assert.equal(result.periodTo, NOW.toISOString());
  assert.equal(result.fileName, 'payouts-month-2026-12.csv');

  const leadIds = body(result).map(row => column(row, 4));
  assert.deepEqual(leadIds, ['1', '1', '2', '4'], 'попали только декабрьские записи');
  assert.ok(!leadIds.includes('3'), 'заявка без даты не попала');
  assert.ok(!leadIds.includes('5'), '30 ноября 23:00 МСК — не декабрь');
  assert.equal(result.rows, 4);

  const j = new Date('2026-12-01T00:00:00+03:00');
  assert.equal(monthStart(NOW, TZ).toISOString(), j.toISOString());
});

test('month: 1 декабря 00:30 МСК включается, 30 ноября 23:30 МСК — нет', () => {
  const db = makeDb();
  run(db, "INSERT INTO people(id,tg,name) VALUES(100,1,'Иван')");
  run(db, "INSERT INTO leads(id,partner,tg,name,created_at) VALUES(1,100,1,'Ранняя','2026-11-30T21:30:00.000Z')");
  run(db, "INSERT INTO leads(id,partner,tg,name,created_at) VALUES(2,100,2,'Поздняя','2026-11-30T20:30:00.000Z')");
  run(db, "INSERT INTO finance(lead,amount,level) VALUES(1,100,1)");
  run(db, "INSERT INTO finance(lead,amount,level) VALUES(2,100,1)");

  const rows = body(buildExport({ db, mode: 'month', now: NOW }));
  assert.deepEqual(rows.map(row => column(row, 4)), ['1'], 'ровно одна запись — 1 декабря 00:30 МСК');
});

// ---------------------------------------------------------------------------
// Курсор выгрузки
// ---------------------------------------------------------------------------

test('since: только выплаченные, курсор двигает только markExported', () => {
  const db = seeded();

  const first = buildExport({ db, mode: 'since', now: NOW });
  assert.equal(first.rows, 2, 'две выплаченные строки (400 и 20)');
  assert.deepEqual(body(first).map(row => column(row, 4)), ['1', '1']);
  assert.equal(first.fileName, 'payouts-since-20261214.csv');

  const stored = get(db, 'SELECT * FROM exports WHERE id = ?', first.batchId);
  assert.equal(stored.kind, 'since');
  assert.equal(stored.rows, 2);
  assert.equal(stored.file, null, 'buildExport НЕ отмечает отправку');
  assert.equal(stored.period_from, null, 'курсора ещё не было');

  // повторное формирование без отправки курсор не двигает
  const again = buildExport({ db, mode: 'since', now: '2026-12-14T12:05:00.000Z' });
  assert.equal(again.rows, 2, 'без markExported строки не пропадают');
  assert.equal(again.batchId, first.batchId + 1);

  // после успешной отправки — курсор на месте, повторный экспорт пуст
  markExported({ db, batchId: again.batchId, file: again.fileName, now: '2026-12-14T12:06:00.000Z' });
  const empty = buildExport({ db, mode: 'since', now: '2026-12-14T12:10:00.000Z' });
  assert.equal(empty.rows, 0, 'повторный since не дублирует строки');
  assert.deepEqual(body(empty), []);
  assert.equal(empty.periodFrom, '2026-12-14T12:05:00.000Z', 'period_from = момент прошлой успешной выгрузки');

  // новая выплата попадает ровно один раз
  run(db, "INSERT INTO payouts(lead,partner,amount,level,operation_key,paid_at) VALUES(2,100,400,1,'pay:2:1','2026-12-14T12:20:00.000Z')");
  const next = buildExport({ db, mode: 'since', sinceExportId: empty.batchId, now: '2026-12-14T12:30:00.000Z' });
  assert.equal(next.rows, 1, 'только новая выплата');
  assert.equal(column(body(next)[0], 4), '2');
  assert.equal(column(body(next)[0], 9), '400');

  // неуспешная (не отмеченная) выгрузка курсором не становится
  const afterUnsent = buildExport({ db, mode: 'since', sinceExportId: next.batchId, now: '2026-12-14T12:40:00.000Z' });
  assert.equal(afterUnsent.rows, 1, 'next не отправлен — его строки повторяются, а не теряются');
});

test('since: первая выгрузка без курсора не берёт невыплаченные начисления', () => {
  const db = seeded();
  const result = buildExport({ db, mode: 'since', now: NOW });
  const leads = body(result).map(row => column(row, 4));
  assert.deepEqual(leads, ['1', '1'], 'заявки 2–5 не выплачены и в since не попадают');
  assert.equal(result.periodFrom, null);
  assert.equal(result.periodTo, NOW.toISOString());
});

test('markExported: обновляет запись и валидирует аргументы', () => {
  const db = seeded();
  const result = buildExport({ db, mode: 'full', now: NOW });
  const marked = markExported({ db, batchId: result.batchId, file: result.fileName, now: NOW });
  assert.equal(marked.ok, true);
  assert.equal(marked.file, result.fileName);
  assert.equal(marked.rows, 6);
  assert.equal(get(db, 'SELECT file FROM exports WHERE id = ?', result.batchId).file, result.fileName);

  assert.throws(() => markExported({ db, batchId: result.batchId, file: '   ' }), /Не указан файл/);
  assert.throws(() => markExported({ db, batchId: 9999, file: 'x.csv' }), /не найдена/);
  assert.throws(() => markExported({ db, batchId: 0, file: 'x.csv' }), /Не указана выгрузка/);
});

// ---------------------------------------------------------------------------
// Имя файла, режимы, терпимость к схеме
// ---------------------------------------------------------------------------

test('имена файлов по контракту', () => {
  assert.equal(exportFileName('full', NOW, TZ), 'payouts-full-20261214-1500.csv');
  assert.equal(exportFileName('month', NOW, TZ), 'payouts-month-2026-12.csv');
  assert.equal(exportFileName('since', NOW, TZ), 'payouts-since-20261214.csv');
  assert.throws(() => exportFileName('week', NOW, TZ), /Неизвестный режим/);
  assert.throws(() => buildExport({ db: seeded(), mode: 'week', now: NOW }), /Неизвестный режим/);
});

test('работает на пустой базе без таблиц и с обёрткой openDb', () => {
  const empty = new DatabaseSync(':memory:');
  const result = buildExport({ db: empty, mode: 'full', now: NOW });
  assert.equal(result.rows, 0);
  assert.equal(result.batchId, null, 'таблицы exports нет — batchId null');
  assert.equal(parseCsv(result.csv).length, 1, 'только заголовок');
  assert.equal(parseCsv(result.csv)[0].join(';'), COLUMNS.join(';'));
  assert.throws(() => markExported({ db: empty, batchId: 1, file: 'x.csv' }), /не найдена/);

  const raw = seeded();
  const wrapper = {
    db: raw,
    get: (sql, ...args) => raw.prepare(sql).get(...args),
    all: (sql, ...args) => raw.prepare(sql).all(...args),
    run: (sql, ...args) => raw.prepare(sql).run(...args)
  };
  const wrapped = buildExport({ db: wrapper, mode: 'full', now: NOW });
  assert.equal(wrapped.rows, 6, 'обёртка { get, all, run } работает так же');
  assert.equal(wrapped.csv, buildExport({ db: raw, mode: 'full', now: NOW }).csv);
});
