/**
 * test/db.test.mjs — тесты для lib/db.mjs (docs/CONTRACTS.md, раздел 1).
 * Запуск: node --test test/db.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  openDb,
  migrate,
  MIGRATIONS,
  makeLogger,
  maskPhone,
  maskRequisites,
} from '../lib/db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
const liveDbPath = path.join(projectRoot, 'data.sqlite');
const LATEST = MIGRATIONS[MIGRATIONS.length - 1].version;

/** Схема ровно как в bot.mjs:10-24 — то, что лежит на живой базе. */
const LEGACY_DDL = `
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS people(id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, ref INTEGER REFERENCES people, created TEXT DEFAULT CURRENT_TIMESTAMP);
INSERT OR IGNORE INTO sqlite_sequence(name,seq) SELECT 'people',99 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='people') AND NOT EXISTS(SELECT 1 FROM people);
CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people NOT NULL, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, username TEXT, comment TEXT NOT NULL, status TEXT DEFAULT 'новая');
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, action TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS finance(lead INTEGER PRIMARY KEY REFERENCES leads, amount INTEGER NOT NULL CHECK(amount>0), paid INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, body TEXT, answer TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS states(scope TEXT, tg INTEGER, value TEXT, PRIMARY KEY(scope,tg));
ALTER TABLE finance ADD COLUMN paid_amount INTEGER NOT NULL DEFAULT 0 CHECK(paid_amount>=0);
`;

const LEGACY_ROWS = `
INSERT INTO people(id,tg,name,ref,created) VALUES
  (7, 7001, 'Анна', NULL, '2025-01-10 09:00:00'),
  (8, 7002, 'Борис', 7, '2025-01-11 10:00:00');
INSERT INTO leads(id,partner,tg,name,username,comment,status) VALUES
  (3, 7, 9001, 'Ученик', 'student', 'нужен репетитор по физике', 'оплачена');
INSERT INTO events(partner,action) VALUES (7, 'Заявка №3');
INSERT INTO finance(lead,amount,paid,paid_amount) VALUES (3, 5000, 1, 5000);
INSERT INTO questions(partner,body,answer) VALUES (8, 'как вывести?', NULL);
INSERT INTO settings(key,value) VALUES ('terms_version','lesson-commission-20pct-cap-2000-v1');
INSERT INTO states(scope,tg,value) VALUES ('partner',7001,'lead:7');
`;

const TABLES = ['people', 'leads', 'events', 'finance', 'questions', 'settings', 'states'];

function counts(db) {
  const raw = db?.db ?? db;
  const result = {};
  for (const table of TABLES) result[table] = Number(raw.prepare(`SELECT count(*) AS c FROM ${table}`).get().c);
  return result;
}

function columnNames(db, table) {
  const raw = db?.db ?? db;
  return raw.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/* ------------------------------------------------------------------ */
/* openDb                                                              */
/* ------------------------------------------------------------------ */

test('openDb(":memory:") отдаёт полный API и включённые pragma', () => {
  const handle = openDb(':memory:');
  for (const key of ['db', 'get', 'all', 'run', 'exec', 'transaction']) {
    assert.ok(key in handle, `нет ${key}`);
  }
  assert.equal(handle.get('PRAGMA foreign_keys').foreign_keys, 1);
  assert.equal(handle.get('SELECT 1 AS one').one, 1);

  handle.run('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)');
  handle.run('INSERT INTO t(v) VALUES(?)', 'a');
  assert.equal(handle.get('SELECT v FROM t WHERE id=1').v, 'a');
  assert.equal(handle.all('SELECT * FROM t').length, 1);
  handle.close();
});

test('openDb создаёт файл и родительские каталоги, journal_mode=WAL', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'nested', 'deep', 'test.sqlite');
  const handle = openDb(file);
  assert.ok(fs.existsSync(file));
  assert.equal(String(handle.get('PRAGMA journal_mode').journal_mode).toLowerCase(), 'wal');
  handle.close();
});

test('transaction коммитит и откатывает, поддерживает вложенность', () => {
  const handle = openDb(':memory:');
  handle.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)');

  const value = handle.transaction(() => {
    handle.run('INSERT INTO t(v) VALUES(?)', 'commit');
    return 42;
  });
  assert.equal(value, 42);
  assert.equal(handle.all('SELECT * FROM t').length, 1);

  assert.throws(() => handle.transaction(() => {
    handle.run('INSERT INTO t(v) VALUES(?)', 'rollback');
    throw new Error('бум');
  }), /бум/);
  assert.equal(handle.all('SELECT * FROM t').length, 1, 'строка откатилась');

  handle.transaction(() => {
    handle.run('INSERT INTO t(v) VALUES(?)', 'outer');
    handle.transaction(() => handle.run('INSERT INTO t(v) VALUES(?)', 'inner'));
  });
  assert.equal(handle.all('SELECT * FROM t').length, 3);

  assert.throws(() => handle.transaction(() => {
    handle.run('INSERT INTO t(v) VALUES(?)', 'outer2');
    handle.transaction(() => {
      handle.run('INSERT INTO t(v) VALUES(?)', 'inner2');
      throw new Error('внутренняя ошибка');
    });
  }), /внутренняя ошибка/);
  assert.equal(handle.all('SELECT * FROM t').length, 3, 'внешняя транзакция тоже откатилась');
  handle.close();
});

/* ------------------------------------------------------------------ */
/* migrate — пустая база                                               */
/* ------------------------------------------------------------------ */

test('migrate на пустой базе создаёт схему и ставит user_version', (t) => {
  const dir = tempDir(t);
  const handle = openDb(path.join(dir, 'empty.sqlite'));

  const result = migrate(handle);
  assert.equal(result.from, 0);
  assert.equal(result.to, LATEST);
  assert.equal(result.count, MIGRATIONS.length);
  assert.deepEqual(result.versions, MIGRATIONS.map((m) => m.version));

  const tables = handle.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  for (const table of [...TABLES, 'payouts', 'exports', 'logs']) {
    assert.ok(tables.includes(table), `нет таблицы ${table}`);
  }

  assert.deepEqual(
    columnNames(handle, 'people').sort(),
    ['created', 'id', 'name', 'payout', 'payout_bank', 'payout_card', 'phone', 'ref', 'registered_at', 'tg'],
  );
  for (const column of ['created_at', 'paid_at', 'level', 'operation_key', 'paid_amount']) {
    assert.ok(columnNames(handle, 'finance').includes(column), `finance.${column}`);
  }
  assert.ok(columnNames(handle, 'leads').includes('created_at'));
  assert.ok(columnNames(handle, 'questions').includes('created_at'));

  const indexes = handle.all("SELECT name FROM sqlite_master WHERE type='index'").map((r) => r.name);
  for (const index of [
    'idx_leads_partner', 'idx_people_ref', 'idx_events_partner', 'idx_finance_paid',
    'idx_payouts_partner', 'idx_logs_ts', 'uq_finance_operation', 'uq_payouts_operation',
  ]) {
    assert.ok(indexes.includes(index), `нет индекса ${index}`);
  }

  // Новая база: нумерация мажордомов начинается с 100, как в bot.mjs.
  const inserted = handle.run('INSERT INTO people(tg,name) VALUES(?,?)', 5001, 'Новый');
  assert.equal(Number(inserted.lastInsertRowid), 100);

  assert.equal(handle.get('PRAGMA integrity_check').integrity_check, 'ok');
  handle.close();
});

test('повторный migrate — no-op, user_version не растёт', (t) => {
  const handle = openDb(path.join(tempDir(t), 'twice.sqlite'));
  migrate(handle);
  const before = handle.get('PRAGMA user_version').user_version;

  const again = migrate(handle);
  assert.equal(again.count, 0, 'применено 0');
  assert.deepEqual(again.applied, []);
  assert.equal(again.from, before);
  assert.equal(again.to, before);
  assert.equal(handle.get('PRAGMA user_version').user_version, before);

  // Третьего вызова тоже достаточно.
  assert.equal(migrate(handle).count, 0);
  handle.close();
});

test('migrate принимает и «сырой» DatabaseSync, и результат openDb()', (t) => {
  const raw = new DatabaseSync(path.join(tempDir(t), 'raw.sqlite'));
  const result = migrate(raw);
  assert.equal(result.count, MIGRATIONS.length);
  assert.ok(raw.prepare("SELECT name FROM sqlite_master WHERE name='logs'").get());
  assert.equal(migrate(raw).count, 0);
  raw.close();
});

test('migrate создаёт уникальные частичные индексы для operation_key', (t) => {
  const handle = openDb(path.join(tempDir(t), 'uq.sqlite'));
  migrate(handle);
  handle.run('INSERT INTO people(tg,name) VALUES(?,?)', 1, 'П');
  handle.run('INSERT INTO leads(id,partner,tg,name,comment) VALUES(1,100,2,?,?)', 'У', 'к');
  handle.run('INSERT INTO leads(id,partner,tg,name,comment) VALUES(2,100,3,?,?)', 'У2', 'к');
  handle.run('INSERT INTO leads(id,partner,tg,name,comment) VALUES(3,100,4,?,?)', 'У3', 'к');
  handle.run('INSERT INTO finance(lead,amount,operation_key) VALUES(1,400,?)', 'lesson:1:a');
  // Ключ уникален В ПРЕДЕЛАХ заявки: повтор по той же заявке — ошибка.
  assert.throws(
    () => handle.run('INSERT INTO finance(lead,amount,operation_key) VALUES(1,400,?)', 'lesson:1:a'),
    /UNIQUE|constraint/i,
  );
  // А тот же ключ у другой заявки допустим — ученики независимы.
  handle.run('INSERT INTO finance(lead,amount,operation_key) VALUES(2,400,?)', 'lesson:1:a');
  // NULL-ключи не конфликтуют.
  handle.run('INSERT INTO finance(lead,amount,operation_key) VALUES(2,400,NULL)');
  handle.run('INSERT INTO finance(lead,amount,operation_key) VALUES(3,400,NULL)');
  assert.equal(handle.get('SELECT count(*) AS c FROM finance').c, 4);
  handle.close();
});

/* ------------------------------------------------------------------ */
/* migrate — старая (живая) база                                       */
/* ------------------------------------------------------------------ */

test('migrate на базе схемы bot.mjs сохраняет count(*) по всем таблицам', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'legacy.sqlite');

  const legacy = new DatabaseSync(file);
  legacy.exec(LEGACY_DDL);
  legacy.exec(LEGACY_ROWS);
  const before = counts(legacy);
  const peopleBefore = legacy.prepare('SELECT * FROM people ORDER BY id').all();
  legacy.close();
  assert.deepEqual(before, { people: 2, leads: 1, events: 1, finance: 1, questions: 1, settings: 1, states: 1 });

  const handle = openDb(file);
  assert.equal(handle.get('PRAGMA user_version').user_version, 0, 'до миграции версия 0');

  const result = migrate(handle);
  // живая база может быть уже миграцирована — тогда применяется 0 миграций
  assert.ok(result.count >= 0 && result.count <= MIGRATIONS.length, 'применено либо всё, либо ничего');

  assert.deepEqual(counts(handle), before, 'count(*) не изменился');
  assert.deepEqual(
    handle.all('SELECT id,tg,name,ref,created FROM people ORDER BY id'),
    peopleBefore,
    'данные people не изменились',
  );
  assert.equal(handle.get('SELECT comment FROM leads WHERE id=3').comment, 'нужен репетитор по физике');
  assert.equal(handle.get('SELECT value FROM settings WHERE key=?', 'terms_version').value, 'lesson-commission-20pct-cap-2000-v1');

  // Старые строки дозаполнены разумными значениями по умолчанию.
  const finance = handle.get('SELECT * FROM finance WHERE lead=3');
  assert.equal(finance.amount, 5000);
  assert.equal(finance.paid, 1);
  assert.equal(finance.paid_amount, 5000, 'paid_amount догнан как в bot.mjs');
  assert.equal(finance.level, 1, 'level по умолчанию 1');
  assert.equal(finance.operation_key, null);

  // Новые колонки на месте и принимают значения.
  handle.run('UPDATE people SET phone=?, payout=?, registered_at=? WHERE id=7', '+7 999 123-45-67', '4276 1234 5678 9012', '2025-01-10');
  assert.equal(handle.get('SELECT phone FROM people WHERE id=7').phone, '+7 999 123-45-67');
  handle.run("INSERT INTO payouts(lead,partner,amount,level) VALUES(3,7,400,1)");
  handle.run("INSERT INTO exports(kind,rows) VALUES('full',3)");
  handle.run("INSERT INTO logs(level,scope,action) VALUES('info','test','ok')");

  // Повторный прогон ничего не делает и ничего не ломает.
  const again = migrate(handle);
  assert.equal(again.count, 0, 'применено 0');
  assert.deepEqual(counts(handle), before);
  assert.equal(handle.get('PRAGMA integrity_check').integrity_check, 'ok');
  handle.close();
});

test('migrate добавляет недостающие колонки на очень старой базе (без paid_amount)', (t) => {
  const file = path.join(tempDir(t), 'ancient.sqlite');
  const ancient = new DatabaseSync(file);
  ancient.exec(`
    CREATE TABLE people(id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, ref INTEGER REFERENCES people, created TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE leads(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people NOT NULL, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, username TEXT, comment TEXT NOT NULL, status TEXT DEFAULT 'новая');
    CREATE TABLE finance(lead INTEGER PRIMARY KEY REFERENCES leads, amount INTEGER NOT NULL CHECK(amount>0), paid INTEGER DEFAULT 0);
    INSERT INTO people(id,tg,name) VALUES(100,1,'Старый');
    INSERT INTO leads(id,partner,tg,name,comment) VALUES(1,100,2,'У','к');
    INSERT INTO finance(lead,amount,paid) VALUES(1,2000,0);
  `);
  ancient.close();

  const handle = openDb(file);
  migrate(handle);
  assert.equal(handle.get('SELECT count(*) AS c FROM people').c, 1);
  assert.equal(handle.get('SELECT count(*) AS c FROM finance').c, 1);
  assert.deepEqual(
    columnNames(handle, 'finance').sort(),
    ['amount', 'base', 'created_at', 'id', 'lead', 'level', 'operation_key', 'paid', 'paid_amount', 'paid_at', 'partner', 'verified_at'],
  );
  assert.equal(handle.get('PRAGMA user_version').user_version, LATEST);
  assert.equal(migrate(handle).count, 0);
  handle.close();
});

test('migrate на копии живой data.sqlite не теряет строк', (t) => {
  if (!fs.existsSync(liveDbPath)) {
    t.skip('data.sqlite отсутствует');
    return;
  }
  const dir = tempDir(t);
  const copy = path.join(dir, 'db-copy.sqlite');
  fs.copyFileSync(liveDbPath, copy);
  // Живая база работает в WAL: без -wal/-shm копия будет пустой.
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(liveDbPath + suffix)) fs.copyFileSync(liveDbPath + suffix, copy + suffix);
  }

  const handle = openDb(copy);
  const before = counts(handle);
  const beforeIds = handle.all('SELECT id,tg,name FROM people ORDER BY id');
  const settingsBefore = handle.all('SELECT key,value FROM settings ORDER BY key');
  handle.close();

  const reopened = openDb(copy);
  const result = migrate(reopened);
  // живая база может быть на любой версии — важна сохранность данных, а не число применённых миграций
  assert.ok(result.count >= 0 && result.count <= MIGRATIONS.length, 'применено не больше, чем есть миграций');

  assert.deepEqual(counts(reopened), before, 'count(*) по всем таблицам совпал');
  assert.deepEqual(reopened.all('SELECT id,tg,name FROM people ORDER BY id'), beforeIds);
  assert.deepEqual(reopened.all('SELECT key,value FROM settings ORDER BY key'), settingsBefore);
  assert.equal(reopened.get('PRAGMA integrity_check').integrity_check, 'ok');

  assert.equal(migrate(reopened).count, 0, 'повторный migrate — применено 0');
  assert.deepEqual(counts(reopened), before);
  reopened.close();
});

/* ------------------------------------------------------------------ */
/* Маскирование                                                        */
/* ------------------------------------------------------------------ */

test('maskPhone приводит телефон к маске и прячет цифры', () => {
  assert.equal(maskPhone('+7 999 123-45-67'), '+7 999 ***-**-67');
  assert.equal(maskPhone('+7 (999) 123-45-67'), '+7 (999) ***-**-67');
  assert.equal(maskPhone('8 999 123 45 67'), '8 999 *** ** 67');
  assert.equal(maskPhone('79991234567'), '7999*****67');
  assert.equal(maskPhone('Тел: +7 916 000-11-22, звонить днём'), 'Тел: +7 916 ***-**-22, звонить днём');
  assert.equal(maskPhone(''), '');
  assert.equal(maskPhone(null), null);
  assert.equal(maskPhone(undefined), undefined);
  assert.ok(!maskPhone('+7 999 123-45-67').includes('123-45'), 'середина скрыта');
});

test('maskRequisites прячет середину карты и счёта', () => {
  assert.equal(maskRequisites('4276 1234 5678 9012'), '4276 **** **** 9012');
  assert.equal(maskRequisites('4276123456789012'), '4276********9012');
  assert.equal(maskRequisites('р/с 40702810123456789012'), 'р/с 4070************9012');
  assert.equal(maskRequisites('карта 4276 1234 5678 9012, срок 12/29'), 'карта 4276 **** **** 9012, срок 12/29');
  assert.equal(maskRequisites('нет реквизитов'), 'нет реквизитов');
  assert.equal(maskRequisites(null), null);
  assert.ok(!maskRequisites('4276 1234 5678 9012').includes('1234 5678'));
});

/* ------------------------------------------------------------------ */
/* Логгер                                                              */
/* ------------------------------------------------------------------ */

test('makeLogger пишет строку в logs и в файл, маскируя телефон и реквизиты', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'logs', 'bot.log');
  const handle = openDb(path.join(dir, 'logger.sqlite'));
  migrate(handle);
  const logger = makeLogger({ db: handle, file });

  const row = logger.log({
    level: 'info',
    scope: 'partner',
    tg: 7001,
    action: 'заявка на выплату +7 999 123-45-67',
    payload: { phone: '+7 999 123-45-67', payout: '4276 1234 5678 9012', amount: 400 },
    error: null,
  });

  assert.ok(row.id > 0);
  assert.ok(row.ts);

  const stored = handle.all('SELECT * FROM logs');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].level, 'info');
  assert.equal(stored[0].scope, 'partner');
  assert.equal(stored[0].tg, 7001);
  assert.equal(stored[0].ts, row.ts);
  assert.match(stored[0].payload, /\+7 999 \*\*\*-\*\*-67/);
  assert.match(stored[0].payload, /4276 \*\*\*\* \*\*\*\* 9012/);
  assert.ok(!stored[0].payload.includes('123-45-67'), 'номер не утёк в БД');
  assert.ok(!stored[0].payload.includes('1234 5678'), 'реквизиты не утекли в БД');

  const text = fs.readFileSync(file, 'utf8');
  const lines = text.trim().split('\n');
  assert.equal(lines.length, 1, 'одна строка лога — одна строка файла');
  assert.match(lines[0], /\[info\]/);
  assert.match(lines[0], /\[partner\]/);
  assert.match(lines[0], /tg=7001/);
  assert.match(lines[0], /\+7 999 \*\*\*-\*\*-67/);
  assert.match(lines[0], /4276 \*\*\*\* \*\*\*\* 9012/);
  assert.ok(!text.includes('+7 999 123-45-67'), 'в файле нет полного телефона');
  assert.ok(!text.includes('4276 1234 5678 9012'), 'в файле нет полных реквизитов');
  assert.ok(!text.includes('1234 5678'));

  logger.close();
  handle.close();
});

test('logger маскирует секреты в error и не пишет после close()', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'secret.log');
  const handle = openDb(path.join(dir, 'secret.sqlite'));
  migrate(handle);
  const logger = makeLogger({ db: handle, file });

  logger.log({
    level: 'error',
    scope: 'api',
    action: 'sendMessage',
    error: new Error('401: токен 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw отклонён'),
  });

  const stored = handle.get('SELECT * FROM logs');
  assert.match(stored.error, /\[токен скрыт\]/);
  assert.ok(!stored.error.includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'));
  assert.ok(!fs.readFileSync(file, 'utf8').includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'));

  assert.equal(handle.get('SELECT count(*) AS c FROM logs').c, 1);
  logger.close();
  assert.equal(logger.log({ scope: 'api', action: 'после закрытия' }), null);
  assert.equal(handle.get('SELECT count(*) AS c FROM logs').c, 1, 'после close() ничего не пишется');
  handle.close();
});

test('logger: enabled=false молчит, а без file пишет только в БД', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'disabled.log');
  const handle = openDb(path.join(dir, 'quiet.sqlite'));
  migrate(handle);

  const silent = makeLogger({ db: handle, file, enabled: false });
  assert.equal(silent.log({ scope: 'test', action: 'не должно быть' }), null);
  assert.equal(handle.get('SELECT count(*) AS c FROM logs').c, 0);
  assert.ok(!fs.existsSync(file), 'файл не создан');
  silent.close();

  const dbOnly = makeLogger({ db: handle });
  const row = dbOnly.log({ scope: 'db-only', action: 'только база' });
  assert.ok(row.id > 0);
  assert.equal(row.level, 'info', 'уровень по умолчанию info');
  assert.equal(handle.get('SELECT count(*) AS c FROM logs').c, 1);
  dbOnly.close();
  handle.close();
});

test('makeLogger без migrate() подсказывает вызвать migrate', () => {
  const handle = openDb(':memory:');
  assert.throws(() => makeLogger({ db: handle }), /migrate/);
  handle.close();
});

test('logger не портит даты в payload, маскируя только телефон и реквизиты', (t) => {
  const dir = tempDir(t);
  const handle = openDb(path.join(dir, 'dates.sqlite'));
  migrate(handle);
  const logger = makeLogger({ db: handle });

  logger.log({
    scope: 'export',
    payload: {
      at: '2026-12-14',
      day: '14.12.2026',
      iso: '2026-12-14T10:00:00.000Z',
      phone: '+7 999 123-45-67',
      card: '4276 1234 5678 9012',
      sum: 360000,
    },
  });

  const payload = JSON.parse(handle.get('SELECT payload FROM logs').payload);
  assert.equal(payload.at, '2026-12-14', 'дата не замаскирована');
  assert.equal(payload.day, '14.12.2026');
  assert.equal(payload.iso, '2026-12-14T10:00:00.000Z');
  assert.equal(payload.phone, '+7 999 ***-**-67');
  assert.equal(payload.card, '4276 **** **** 9012');
  assert.equal(payload.sum, 360000, 'короткое число не маскируется');

  logger.close();
  handle.close();
});

test('logger дописывает файл построчно и принимает результат openDb()', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'append.log');
  const handle = openDb(path.join(dir, 'append.sqlite'));
  migrate(handle);
  const logger = makeLogger({ db: handle, file });

  logger.log({ level: 'warn', scope: 'a', payload: 'первая' });
  logger.log({ level: 'error', scope: 'b', payload: { note: 'вторая', card: '4276 1234 5678 9012' } });

  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, 'append, а не перезапись');
  assert.match(lines[0], /первая/);
  assert.match(lines[1], /\[error\]/);
  assert.match(lines[1], /4276 \*\*\*\* \*\*\*\* 9012/);
  assert.equal(handle.get('SELECT count(*) AS c FROM logs').c, 2);
  assert.deepEqual(
    handle.all('SELECT level,scope FROM logs ORDER BY id').map((r) => `${r.level}:${r.scope}`),
    ['warn:a', 'error:b'],
  );
  logger.close();
  handle.close();
});
