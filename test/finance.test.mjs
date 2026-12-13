import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  RATES,
  CAPS,
  accrueLesson,
  payoutLead,
  financeSummary,
  referralTree,
} from '../lib/finance.mjs';

/* ------------------------------------------------------------------ */
/* Мини-схема: lib/db.mjs пишется параллельно, поэтому DDL — свой.     */
/* ------------------------------------------------------------------ */

function financeDDL({ partner = true, migrated = true } = {}) {
  const columns = [
    'id INTEGER PRIMARY KEY AUTOINCREMENT',
    'lead INTEGER NOT NULL REFERENCES leads',
    'amount INTEGER NOT NULL CHECK(amount > 0)',
    'paid INTEGER NOT NULL DEFAULT 0',
    'paid_amount INTEGER NOT NULL DEFAULT 0 CHECK(paid_amount >= 0)',
  ];
  if (partner) columns.push('partner INTEGER REFERENCES people');
  if (migrated) columns.push('level INTEGER NOT NULL DEFAULT 1', 'operation_key TEXT', 'created_at TEXT', 'paid_at TEXT');
  return `CREATE TABLE finance(${columns.join(', ')});`;
}

function openDb({ partner = true, migrated = true } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE people(id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, ref INTEGER REFERENCES people, created TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE leads(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people NOT NULL, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, username TEXT, comment TEXT NOT NULL, status TEXT DEFAULT 'новая');
    ${financeDDL({ partner, migrated })}
    CREATE TABLE payouts(id INTEGER PRIMARY KEY, lead INTEGER, partner INTEGER, amount INTEGER NOT NULL, level INTEGER NOT NULL DEFAULT 1, operation_key TEXT, paid_at TEXT);
    ${migrated ? 'CREATE UNIQUE INDEX uq_finance_operation ON finance(operation_key) WHERE operation_key IS NOT NULL;\nCREATE UNIQUE INDEX uq_payouts_operation ON payouts(operation_key) WHERE operation_key IS NOT NULL;' : ''}
  `);
  return db;
}

function addPerson(db, { id, tg = 1000 + id, name, ref = null }) {
  db.prepare('INSERT INTO people(id, tg, name, ref) VALUES(?, ?, ?, ?)').run(id, tg, name, ref);
}

function addLead(db, { id, partner, tg = 900000 + id, name = 'Ученик' }) {
  db.prepare('INSERT INTO leads(id, partner, tg, name, comment) VALUES(?, ?, ?, ?, ?)')
    .run(id, partner, tg, name, 'заявка с сайта');
}

/**
 * Анна (1) → Борис (2) → Вера (3) → заявка 100.
 * Для заявки 100: уровень 1 — Вера, уровень 2 — Борис, Анна — уже третий (не начисляется).
 */
function fixture(options = {}) {
  const db = openDb(options);
  addPerson(db, { id: 1, name: 'Анна' });
  addPerson(db, { id: 2, name: 'Борис', ref: 1 });
  addPerson(db, { id: 3, name: 'Вера', ref: 2 });
  addLead(db, { id: 100, partner: 3, tg: 9100 });
  return db;
}

const money = (db, sql, ...args) => Number(db.prepare(sql).get(...args)?.total ?? 0);
const financeRows = db => Number(db.prepare('SELECT COUNT(*) AS total FROM finance').get().total);

test('константы правил: 20 % / 5 %, потолки по 2 000 ₽', () => {
  assert.deepEqual(RATES, { level1: 0.20, level2: 0.05 });
  assert.deepEqual(CAPS, { level1: 2000, level2: 2000 });
});

test('урок 2 000 ₽ → 400 ₽ партнёру и 20 ₽ на второй уровень', () => {
  const db = fixture();
  const result = accrueLesson({
    db, leadId: 100, lessonCostRub: 2000,
    eventKey: 'lesson:100:2026-01-10T10:00:00Z',
    now: '2026-01-10T10:00:00Z',
  });

  assert.equal(result.ok, true);
  assert.equal(result.alreadyExists, false);
  assert.equal(result.operationKey, 'lesson:100:2026-01-10T10:00:00Z');
  assert.deepEqual(result.level1, { partner: 3, amount: 400, capped: false });
  assert.deepEqual(result.level2, { partner: 2, amount: 20, capped: false });
  assert.equal(result.total, 420);

  assert.equal(financeSummary({ db, partnerId: 3 }).accrued, 400);
  assert.equal(financeSummary({ db, partnerId: 2 }).accrued, 20);
  // Третий уровень (Анна) не получает ничего.
  assert.equal(financeSummary({ db, partnerId: 1 }).accrued, 0);
});

test('курс из 5 уроков по 2 000 ₽ упирается в потолок 2 000 ₽', () => {
  const db = fixture();
  let last;
  for (let lesson = 1; lesson <= 5; lesson += 1) {
    last = accrueLesson({ db, leadId: 100, lessonCostRub: 2000, eventKey: `lesson:100:${lesson}` });
    assert.equal(last.level1.amount, 400, `урок ${lesson}`);
  }
  assert.equal(last.level1.capped, true, 'пятый урок упирается в потолок');

  const total1 = money(db, 'SELECT COALESCE(SUM(amount), 0) AS total FROM finance WHERE lead = 100 AND level = 1');
  assert.equal(total1, 2000);
  assert.equal(financeSummary({ db, partnerId: 3 }).accrued, 2000);

  const sixth = accrueLesson({ db, leadId: 100, lessonCostRub: 2000, eventKey: 'lesson:100:6' });
  assert.equal(sixth.level1.amount, 0);
  assert.equal(sixth.level1.capped, true);
  assert.equal(sixth.level2, null, 'база 5 % нулевая — уровня 2 нет');
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS total FROM finance WHERE lead = 100 AND level = 1').get().total),
    5,
    'нулевые начисления не пишутся',
  );

  // Потолок второго уровня считается отдельно: 5 уроков × 20 ₽ = 100 ₽.
  assert.equal(financeSummary({ db, partnerId: 2 }).accrued, 100);
});

test('повтор eventKey не начисляет повторно', () => {
  const db = fixture();
  const key = 'lesson:100:2026-01-11T09:00:00Z';
  const first = accrueLesson({ db, leadId: 100, lessonCostRub: 2000, eventKey: key });
  assert.equal(first.alreadyExists, false);
  const rowsAfterFirst = financeRows(db);
  assert.equal(rowsAfterFirst, 2);

  const before = financeSummary({ db, partnerId: 3 });
  const second = accrueLesson({ db, leadId: 100, lessonCostRub: 2000, eventKey: key });

  assert.equal(second.alreadyExists, true);
  assert.equal(second.level1, null);
  assert.equal(second.level2, null);
  assert.equal(second.total, 0);
  assert.equal(financeRows(db), rowsAfterFirst, 'новых строк нет');
  assert.deepEqual(financeSummary({ db, partnerId: 3 }), before);
  assert.equal(financeSummary({ db, partnerId: 2 }).accrued, 20);
});

test('без пригласившего уровень 2 не начисляется (level2: null)', () => {
  const db = openDb();
  addPerson(db, { id: 5, name: 'Одинокая' });
  addLead(db, { id: 500, partner: 5 });

  const result = accrueLesson({ db, leadId: 500, lessonCostRub: 2000, eventKey: 'lesson:500:1' });
  assert.equal(result.level1.amount, 400);
  assert.equal(result.level2, null);
  assert.equal(financeRows(db), 1);
  assert.equal(financeSummary({ db, partnerId: 5 }).accrued, 400);
});

test('третий уровень не начисляется', () => {
  const db = fixture();
  accrueLesson({ db, leadId: 100, lessonCostRub: 1000, eventKey: 'lesson:100:third' });

  // Вера — уровень 1 (200 ₽), Борис — уровень 2 (10 ₽), Анна — третий (0).
  assert.equal(financeSummary({ db, partnerId: 3 }).accrued, 200);
  assert.equal(financeSummary({ db, partnerId: 2 }).accrued, 10);
  assert.equal(financeSummary({ db, partnerId: 1 }).accrued, 0);
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS total FROM finance WHERE partner = 1').get().total),
    0,
    'строк для третьего уровня нет',
  );
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS total FROM finance WHERE level > 2').get().total),
    0,
  );
});

test('самопривязка people.ref = self не даёт начисления', () => {
  const db = openDb();
  addPerson(db, { id: 7, name: 'Сам себе', ref: 7 });
  addLead(db, { id: 700, partner: 7 });

  const result = accrueLesson({ db, leadId: 700, lessonCostRub: 2000, eventKey: 'lesson:700:1' });
  assert.equal(result.level1.amount, 400);
  assert.equal(result.level2, null);
  assert.equal(financeRows(db), 1);
});

test('цикл A→B→A: начисляются только два уровня', () => {
  const db = openDb();
  addPerson(db, { id: 8, name: 'A' });
  addPerson(db, { id: 9, name: 'B' });
  db.prepare('UPDATE people SET ref = 9 WHERE id = 8').run();
  db.prepare('UPDATE people SET ref = 8 WHERE id = 9').run();
  addLead(db, { id: 800, partner: 9 });

  const result = accrueLesson({ db, leadId: 800, lessonCostRub: 2000, eventKey: 'lesson:800:1' });
  assert.equal(result.level1.partner, 9);
  assert.equal(result.level2.partner, 8);
  assert.equal(result.level2.amount, 20);
  assert.equal(financeRows(db), 2, 'третьего начисления A нет');
  // A получил только 5 % второго уровня — 20 ₽, а не ещё раз 20 % уровня 1.
  assert.equal(financeSummary({ db, partnerId: 8 }).accrued, 20);
  assert.equal(financeSummary({ db, partnerId: 9 }).accrued, 400);
});

test('суммы — целые рубли, без float', () => {
  const db = fixture();
  const result = accrueLesson({ db, leadId: 100, lessonCostRub: 1234, eventKey: 'lesson:100:round' });

  // 1234 × 20 % = 246.8 → 247; 5 % от 247 = 12.35 → 12.
  assert.equal(result.level1.amount, 247);
  assert.equal(result.level2.amount, 12);
  assert.ok(Number.isInteger(financeSummary({ db, partnerId: 3 }).accrued));
  assert.ok(Number.isInteger(financeSummary({ db, partnerId: 2 }).accrued));

  const amountInDb = Number(db.prepare('SELECT amount FROM finance WHERE level = 2').get().amount);
  assert.equal(amountInDb, 12);
  assert.ok(Number.isInteger(amountInDb));
});

test('payoutLead пишет payouts и обнуляет pending', () => {
  const db = fixture();
  accrueLesson({ db, leadId: 100, lessonCostRub: 2000, eventKey: 'lesson:100:p1', now: '2026-02-01T10:00:00Z' });
  accrueLesson({ db, leadId: 100, lessonCostRub: 1000, eventKey: 'lesson:100:p2', now: '2026-02-02T10:00:00Z' });

  const before = financeSummary({ db, partnerId: 3 });
  assert.deepEqual(before, {
    accrued: 600, pending: 600, paid: 0,
    level1: { accrued: 600, pending: 600, paid: 0 },
    level2: { accrued: 0, pending: 0, paid: 0 },
  });

  const payout = payoutLead({ db, leadId: 100, now: '2026-02-10T12:00:00Z' });
  assert.equal(payout.ok, true);
  assert.equal(payout.amount, 630);
  assert.deepEqual(payout.rows, [
    { partner: 3, amount: 400, level: 1 },
    { partner: 2, amount: 20, level: 2 },
    { partner: 3, amount: 200, level: 1 },
    { partner: 2, amount: 10, level: 2 },
  ]);

  const payouts = db.prepare('SELECT partner, amount, level, operation_key, paid_at FROM payouts ORDER BY id').all();
  assert.equal(payouts.length, 4);
  assert.deepEqual(payouts.map(row => [row.partner, row.amount, row.level]), [
    [3, 400, 1], [2, 20, 2], [3, 200, 1], [2, 10, 2],
  ]);
  assert.ok(payouts.every(row => row.operation_key && row.paid_at === '2026-02-10T12:00:00.000Z'));

  const vera = financeSummary({ db, partnerId: 3 });
  assert.deepEqual(vera, {
    accrued: 600, pending: 0, paid: 600,
    level1: { accrued: 600, pending: 0, paid: 600 },
    level2: { accrued: 0, pending: 0, paid: 0 },
  });
  const boris = financeSummary({ db, partnerId: 2 });
  assert.deepEqual(boris, {
    accrued: 30, pending: 0, paid: 30,
    level1: { accrued: 0, pending: 0, paid: 0 },
    level2: { accrued: 30, pending: 0, paid: 30 },
  });

  // Повторная выплата ничего не добавляет.
  const repeat = payoutLead({ db, leadId: 100, now: '2026-02-11T12:00:00Z' });
  assert.equal(repeat.amount, 0);
  assert.deepEqual(repeat.rows, []);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS total FROM payouts').get().total), 4);

  // Новый урок после выплаты — снова pending.
  accrueLesson({ db, leadId: 100, lessonCostRub: 500, eventKey: 'lesson:100:p3' });
  assert.equal(financeSummary({ db, partnerId: 3 }).pending, 100);
});

test('payoutLead без начислений — нулевая выплата', () => {
  const db = fixture();
  const payout = payoutLead({ db, leadId: 100 });
  assert.equal(payout.ok, true);
  assert.equal(payout.amount, 0);
  assert.deepEqual(payout.rows, []);
});

test('дерево рефералов: два уровня, глубже не отдаёт', () => {
  const db = fixture();
  addPerson(db, { id: 4, name: 'Глеб', ref: 3 }); // третий уровень от Анны

  assert.deepEqual(referralTree({ db, partnerId: 1 }), {
    level1: [{ id: 2, name: 'Борис' }],
    level2: [{ id: 3, name: 'Вера', via: 2 }],
  });
  // depth больше двух не расширяет выборку.
  assert.deepEqual(referralTree({ db, partnerId: 1, depth: 10 }), {
    level1: [{ id: 2, name: 'Борис' }],
    level2: [{ id: 3, name: 'Вера', via: 2 }],
  });
  assert.deepEqual(referralTree({ db, partnerId: 1, depth: 1 }), {
    level1: [{ id: 2, name: 'Борис' }],
    level2: [],
  });
  // Вера — второй уровень для Анны; её собственный ребёнок Глеб уже третий и не отдаётся.
  assert.equal(referralTree({ db, partnerId: 1 }).level2.some(person => person.id === 4), false);
  // У Глеба детей нет.
  assert.deepEqual(referralTree({ db, partnerId: 4 }), { level1: [], level2: [] });
  assert.deepEqual(referralTree({ db, partnerId: 0 }), { level1: [], level2: [] });
});

test('сводка и выплаты работают и без колонки finance.partner', () => {
  const db = fixture({ partner: false });
  const result = accrueLesson({ db, leadId: 100, lessonCostRub: 2000, eventKey: 'lesson:100:no-partner-col' });
  assert.equal(result.level1.partner, 3);
  assert.equal(result.level2.partner, 2);

  assert.equal(financeSummary({ db, partnerId: 3 }).accrued, 400);
  assert.equal(financeSummary({ db, partnerId: 2 }).accrued, 20);

  const payout = payoutLead({ db, leadId: 100 });
  assert.deepEqual(payout.rows, [
    { partner: 3, amount: 400, level: 1 },
    { partner: 2, amount: 20, level: 2 },
  ]);
  assert.equal(financeSummary({ db, partnerId: 2 }).pending, 0);
});

test('ошибки: нет заявки, пустой eventKey, отрицательная стоимость', () => {
  const db = fixture();
  const missing = accrueLesson({ db, leadId: 999, lessonCostRub: 1000, eventKey: 'lesson:999:1' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /заявка не найдена/);

  const missingPayout = payoutLead({ db, leadId: 999 });
  assert.equal(missingPayout.ok, false);
  assert.equal(missingPayout.amount, 0);

  assert.throws(() => accrueLesson({ db, leadId: 100, lessonCostRub: 1000, eventKey: '  ' }), /eventKey/);
  assert.throws(() => accrueLesson({ db, leadId: 100, lessonCostRub: -1, eventKey: 'lesson:neg' }), /Стоимость урока/);
});

test('немержированная схема finance — понятная ошибка', () => {
  const db = openDb({ partner: false, migrated: false });
  addPerson(db, { id: 1, name: 'Анна' });
  addLead(db, { id: 10, partner: 1 });

  assert.throws(
    () => accrueLesson({ db, leadId: 10, lessonCostRub: 1000, eventKey: 'lesson:10:1' }),
    /Схема finance не мигрирована/,
  );
});
