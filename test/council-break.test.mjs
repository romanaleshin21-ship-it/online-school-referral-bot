/**
 * test/council-break.test.mjs — адверсариальные тесты «Совет B»: попытка сломать бота
 * по 10 направлениям. Код продукта не меняется; тесты только читают/дергают публичные
 * модули и (для неэкспортируемых функций bot.mjs) разбирают исходник.
 *
 * Запуск:
 *   node --test test/council-break.test.mjs
 *   node --test --test-reporter=spec test/council-break.test.mjs
 *
 * ВАЖНО: часть тестов написана как «атака», а не как регресс. Там, где продукт
 * действительно ломается, тест ПАДАЕТ намеренно — это и есть зафиксированный дефект.
 * Соответствие «тест → вердикт» — в docs/COUNCIL-B-BREAK.md.
 *
 * Зависимости: только node:test, node:assert/strict и встроенные node:*.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  migrate,
  MIGRATIONS,
  maskPhone as dbMaskPhone,
  maskRequisites as dbMaskRequisites,
} from '../lib/db.mjs';
import {
  RATES,
  CAPS,
  accrueLesson,
  payoutLead,
  financeSummary,
  referralTree,
} from '../lib/finance.mjs';
import {
  COLUMNS,
  buildExport,
  csvField,
  markExported,
  maskPhone,
  maskRequisites,
} from '../lib/export.mjs';
import { buildXlsx, csvToRows } from '../lib/xlsx.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TZ = 'Europe/Moscow';
const LATEST = MIGRATIONS[MIGRATIONS.length - 1].version;

/* ------------------------------------------------------------------ */
/* Инструменты                                                         */
/* ------------------------------------------------------------------ */

/**
 * In-memory база после всех миграций. Возвращает и «сырой» DatabaseSync,
 * и обёртку с run/all/get — lib/export.mjs умеет и то, и другое.
 * fk:false нужен, чтобы воспроизвести битые ссылки из легаси-базы/импорта.
 */
function makeDb({ fk = true } = {}) {
  const raw = new DatabaseSync(':memory:');
  migrate(raw);
  raw.exec(`PRAGMA foreign_keys=${fk ? 'ON' : 'OFF'}`);
  const all = (sql, ...args) => raw.prepare(sql).all(...args);
  const get = (sql, ...args) => raw.prepare(sql).get(...args);
  const run = (sql, ...args) => raw.prepare(sql).run(...args);
  return {
    raw,
    prepare: (sql) => raw.prepare(sql),
    all,
    get,
    run,
    exec: (sql) => raw.exec(sql),
  };
}

/** Участник с явным id (нумерация в people начинается с 100, здесь id задаём сами). */
function person(db, id, name, ref = null) {
  db.run('INSERT INTO people(id, tg, name, ref) VALUES(?, ?, ?, ?)', id, 5000 + id, name, ref);
}

/** Заявка (ученик) с явным id. */
function lead(db, id, partner, { name = 'Ученик', created_at = null, status = 'оплачена' } = {}) {
  db.run(
    'INSERT INTO leads(id, partner, tg, name, comment, status, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
    id, partner, 9000 + id, name, 'заявка из теста', status, created_at,
  );
}

const sumLevel = (db, level) => {
  const row = db.get(
    'SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM finance WHERE level = ?',
    level,
  );
  return { total: Number(row.total), count: Number(row.count) };
};

const financeRows = (db, leadId) => db.all(
  'SELECT lead, partner, amount, level, operation_key, base FROM finance WHERE lead = ? ORDER BY id',
  leadId,
);

/** Разбор XLSX (ZIP local headers + deflate) без внешних зависимостей. */
function unzip(buffer) {
  const files = new Map();
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const dataStart = offset + 30 + nameLength + extraLength;
    const data = buffer.subarray(dataStart, dataStart + compressedSize);
    files.set(name, method === 8 ? zlib.inflateRawSync(data) : data);
    offset = dataStart + compressedSize;
  }
  return files;
}

/**
 * bot.mjs — исполняемый скрипт без экспортов, поэтому его валидаторы
 * (cleanPhone/cleanCard) достаём из исходника и исполняем как есть.
 * Это статическая проверка кода, а не имитация: строка берётся из файла.
 */
function botArrow(name) {
  const source = fs.readFileSync(path.join(ROOT, 'bot.mjs'), 'utf8');
  const match = new RegExp(`^const\\s+${name}\\s*=\\s*(.+);\\s*$`, 'm').exec(source);
  assert.ok(match, `в bot.mjs не найдено объявление ${name}`);
  return new Function(`return (${match[1]});`)(); // eslint-disable-line no-new-func
}

/* ------------------------------------------------------------------ */
/* Атака 1. Суммы урока                                                */
/* ------------------------------------------------------------------ */

test('Атака 1. Суммы: 0, минус, 10^9, 1999.5, "2000", null, NaN', async (t) => {
  await t.test('1.1 · 0 ₽: начисления нет, исключения тоже нет (ограничение)', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
    const result = accrueLesson({ db, leadId: 10, lessonCostRub: 0, eventKey: 'zero' });
    assert.equal(result.ok, true);
    assert.equal(result.level1.amount, 0);
    assert.equal(result.level2, null);
    assert.equal(result.total, 0);
    assert.equal(sumLevel(db, 1).count, 0, 'нулевое начисление не пишется');
  });

  await t.test('1.2 · отрицательная, NaN, Infinity, "2000abc", undefined — понятная ошибка', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
    for (const bad of [-1, -0.01, NaN, Infinity, '2000abc', undefined]) {
      assert.throws(
        () => accrueLesson({ db, leadId: 10, lessonCostRub: bad, eventKey: 'bad' }),
        /Стоимость урока/,
        `значение ${String(bad)} должно быть отвергнуто`,
      );
    }
    assert.equal(sumLevel(db, 1).count, 0);
  });

  await t.test('1.3 · 10^9 ₽: потолок 2 000/100, база не переполнена', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
    const result = accrueLesson({ db, leadId: 10, lessonCostRub: 1e9, eventKey: 'big' });
    assert.deepEqual(result.level1, { partner: 2, amount: 2000, capped: true });
    assert.deepEqual(result.level2, { partner: 1, amount: 100, capped: false });
    assert.equal(result.total, 2100);
    const row = db.get('SELECT amount, base FROM finance WHERE level = 1');
    assert.equal(row.amount, 2000);
    assert.equal(row.base, 1e9, 'стоимость урока сохранена в «базе» как есть');
  });

  await t.test('1.4 · 1999.5 ₽ округляется до 2 000: 400/20, база 2 000', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
    const result = accrueLesson({ db, leadId: 10, lessonCostRub: 1999.5, eventKey: 'frac' });
    assert.equal(result.level1.amount, 400);
    assert.equal(result.level2.amount, 20);
    assert.equal(db.get('SELECT base FROM finance WHERE level = 1').base, 2000,
      'toRub округлил стоимость до целых рублей');
  });

  await t.test('1.5 · строка "2000" принимается как число (400/20)', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
    const result = accrueLesson({ db, leadId: 10, lessonCostRub: '2000', eventKey: 'str' });
    assert.equal(result.level1.amount, 400);
    assert.equal(result.level2.amount, 20);
    assert.equal(db.get('SELECT base FROM finance WHERE level = 1').base, 2000);
  });

  await t.test('1.6 · null, "", true, [2000] не должны считаться деньгами', () => {
    const accepted = [];
    for (const value of [null, '', true, [2000], false, [], '   ']) {
      const db = makeDb();
      person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
      try {
        const result = accrueLesson({ db, leadId: 10, lessonCostRub: value, eventKey: 'k' });
        accepted.push({
          value: JSON.stringify(value),
          level1: result.level1?.amount ?? null,
          rows: sumLevel(db, 1).count,
        });
      } catch {
        /* так и должно быть: значение отвергнуто */
      }
    }
    assert.deepEqual(accepted, [], 'нечисловые значения молча приняты как 0/2000');
  });
});

/* ------------------------------------------------------------------ */
/* Атака 2. Реквизиты                                                  */
/* ------------------------------------------------------------------ */

test('Атака 2. Реквизиты: пустая карта, 15/20 цифр, буквы, телефоны', async (t) => {
  await t.test('2.1 · 15 и 20 цифр маскируются, буквы и пусто не ломают выгрузку', () => {
    assert.equal(maskRequisites('123456789012345'), '1234*******2345');
    assert.equal(maskRequisites('12345678901234567890'), '1234************7890');
    assert.equal(maskRequisites('4276 1234 5678 9012'), '4276 **** **** 9012');
    assert.equal(maskRequisites('ABCD EFGH IJKL MNOP'), 'ABCD EFGH IJKL MNOP');
    assert.equal(maskRequisites(''), '');
    assert.equal(maskRequisites(null), '');
    assert.equal(dbMaskRequisites('123456789012345'), '1234*******2345');
  });

  await t.test('2.2 · короткие реквизиты: экспорт маскирует, lib/db — нет', () => {
    assert.equal(maskRequisites('12345678'), '12****78',
      'экспорт короткое значение маскирует (фикс 01:27)');
    assert.notEqual(dbMaskRequisites('12345678'), '12345678',
      'lib/db.mjs/logs возвращает 8-значное значение в открытом виде');
  });

  await t.test('2.3 · телефоны в скобках и через дефис маскируются по контракту', () => {
    assert.equal(maskPhone('+7 (999) 123 45 67'), '+7 (999) *** ** 67');
    assert.equal(maskPhone('8-999-123-45-67'), '8-999-***-**-67');
    assert.equal(dbMaskPhone('+7 (999) 123 45 67'), '+7 (999) *** ** 67');
    assert.equal(dbMaskPhone('8-999-123-45-67'), '8-999-***-**-67');
    assert.ok(!maskPhone('+7 (999) 123 45 67').includes('123 45'));
  });

  await t.test('2.4 · bot.mjs: cleanPhone/cleanCard (статический разбор исходника)', () => {
    const cleanPhone = botArrow('cleanPhone');
    const cleanCard = botArrow('cleanCard');
    assert.equal(cleanPhone('+7 (999) 123 45 67'), '+79991234567');
    assert.equal(cleanPhone('8-999-123-45-67'), '89991234567');
    assert.equal(cleanPhone('123'), null);
    assert.equal(cleanCard(''), null);
    assert.equal(cleanCard('123456789012345'), null, '15 цифр — не карта');
    assert.equal(cleanCard('12345678901234567890'), null, '20 цифр — не карта');
    assert.equal(cleanCard('ABCD EFGH IJKL MNOP'), null);
    assert.equal(cleanCard('4276 1234 5678 9012'), '4276123456789012');
  });

  await t.test('2.5 · выгрузка: как реквизиты попадают в CSV', () => {
    const db = makeDb();
    const add = (id, name, patch = {}) => {
      person(db, id, name);
      for (const [key, value] of Object.entries(patch)) {
        db.run(`UPDATE people SET ${key} = ? WHERE id = ?`, value, id);
      }
    };
    add(100, 'Карта15', { payout_card: '123456789012345' });
    add(101, 'Карта20', { payout_card: '12345678901234567890' });
    add(102, 'Буквы', { payout_card: 'ABCD EFGH IJKL MNOP', payout_bank: 'Сбер' });
    add(103, 'Короткая', { payout_card: '12345678' });
    add(104, 'Пусто');
    add(105, 'Телефон', { phone: '+7 (999) 123 45 67' });
    [100, 101, 102, 103, 104, 105].forEach((partnerId, index) => {
      lead(db, 110 + index, partnerId);
      db.run(
        'INSERT INTO finance(lead, amount, level, operation_key) VALUES(?, 400, 1, ?)',
        110 + index, `op:${partnerId}`,
      );
    });

    const result = buildExport({ db, mode: 'full', now: '2026-12-14T12:00:00Z' });
    const rows = new Map(csvToRows(result.csv).slice(1).map((row) => [row[0], row]));
    assert.equal(rows.get('100')[3], '1234*******2345');
    assert.equal(rows.get('101')[3], '1234************7890');
    assert.equal(rows.get('102')[3], 'ABCD EFGH IJKL MNOP / Сбер');
    // Короткое значение маскируется с 01:27 (см. 2.2); lib/db.mjs всё ещё отдаёт его целиком.
    assert.equal(rows.get('103')[3], '12****78');
    assert.equal(rows.get('104')[3], '');
    assert.equal(rows.get('105')[2], "'+7 (999) *** ** 67",
      'телефон с «+» получает апостроф защиты от формул');
    assert.ok(!result.csv.includes('123456789012345'), '15 цифр в файле целиком нет');
  });
});

/* ------------------------------------------------------------------ */
/* Атака 3. Пригласивший                                               */
/* ------------------------------------------------------------------ */

test('Атака 3. Пригласивший: несуществующий id, свой id, цикл, цепочка 5', async (t) => {
  await t.test('3.1 · несуществующий пригласивший не должен получать комиссию', () => {
    const db = makeDb({ fk: false });
    person(db, 500, 'A');
    lead(db, 600, 9999); // битая ссылка, как в легаси-базе без FK
    const result = accrueLesson({ db, leadId: 600, lessonCostRub: 2000, eventKey: 'ghost' });
    assert.equal(result.ok, false, 'начисление на несуществующего участника 9999');
    assert.equal(result.level1, null);
    assert.equal(sumLevel(db, 1).count, 0);
    const payout = payoutLead({ db, leadId: 600 });
    assert.equal(payout.amount, 0, 'выплата «призраку» 9999');
    assert.equal(db.get('SELECT COUNT(*) AS c FROM payouts').c, 0);
  });

  await t.test('3.2 · самопривязка A→A: 20 % есть, 5 % нет', () => {
    const db = makeDb();
    person(db, 7, 'Сам', 7); lead(db, 70, 7);
    const result = accrueLesson({ db, leadId: 70, lessonCostRub: 2000, eventKey: 'self' });
    assert.equal(result.level1.amount, 400);
    assert.equal(result.level2, null);
    assert.equal(sumLevel(db, 1).count, 1);
  });

  await t.test('3.3 · цикл A→B→A: 5 % не начисляется', () => {
    const db = makeDb();
    person(db, 8, 'A'); person(db, 9, 'B');
    db.run('UPDATE people SET ref = 9 WHERE id = 8');
    db.run('UPDATE people SET ref = 8 WHERE id = 9');
    lead(db, 80, 9);
    const result = accrueLesson({ db, leadId: 80, lessonCostRub: 2000, eventKey: 'cycle' });
    assert.equal(result.level1.partner, 9);
    assert.equal(result.level2, null);
    assert.equal(sumLevel(db, 2).count, 0);
    assert.equal(financeSummary({ db, partnerId: 8 }).accrued, 0);
  });

  await t.test('3.4 · цепочка 5 уровней: платят только 1-й и 2-й', () => {
    const db = makeDb();
    person(db, 1, 'A');
    person(db, 2, 'B', 1);
    person(db, 3, 'C', 2);
    person(db, 4, 'D', 3);
    person(db, 5, 'E', 4);
    lead(db, 90, 5); // заявка у самого глубокого участника

    const result = accrueLesson({ db, leadId: 90, lessonCostRub: 2000, eventKey: 'chain' });
    assert.deepEqual(result.level1, { partner: 5, amount: 400, capped: false });
    assert.deepEqual(result.level2, { partner: 4, amount: 20, capped: false });
    assert.deepEqual(financeRows(db, 90).map((row) => [row.partner, row.amount, row.level]), [
      [5, 400, 1],
      [4, 20, 2],
    ]);
    for (const id of [1, 2, 3]) {
      assert.equal(financeSummary({ db, partnerId: id }).accrued, 0, `участник ${id} — третий уровень`);
    }
    assert.deepEqual(referralTree({ db, partnerId: 1 }), {
      level1: [{ id: 2, name: 'B' }],
      level2: [{ id: 3, name: 'C', via: 2 }],
    });
    assert.deepEqual(referralTree({ db, partnerId: 2, depth: 9 }), {
      level1: [{ id: 3, name: 'C' }],
      level2: [{ id: 4, name: 'D', via: 3 }],
    });
  });
});

/* ------------------------------------------------------------------ */
/* Атака 4. Идемпотентность                                            */
/* ------------------------------------------------------------------ */

test('Атака 4. Идемпотентность: 10 повторов, разные ключи, коллизии', async (t) => {
  await t.test('4.1 · 10 вызовов с одним eventKey — по одной строке на уровень', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
    const results = [];
    for (let i = 0; i < 10; i += 1) {
      results.push(accrueLesson({ db, leadId: 10, lessonCostRub: 2000, eventKey: 'same' }));
    }
    assert.deepEqual([sumLevel(db, 1), sumLevel(db, 2)], [
      { total: 400, count: 1 },
      { total: 20, count: 1 },
    ]);
    assert.equal(results.filter((item) => item.alreadyExists).length, 9);
    assert.equal(results[0].total, 420);
    assert.ok(results.slice(1).every((item) => item.total === 0));
  });

  await t.test('4.2 · повтор без второго уровня: total должен быть 0', () => {
    const db = makeDb();
    person(db, 1, 'A'); lead(db, 30, 1);
    const first = accrueLesson({ db, leadId: 30, lessonCostRub: 2000, eventKey: 'no-l2' });
    const repeat = accrueLesson({ db, leadId: 30, lessonCostRub: 2000, eventKey: 'no-l2' });
    assert.equal(first.total, 400);
    assert.equal(repeat.alreadyExists, true);
    assert.equal(sumLevel(db, 1).count, 1, 'новых строк нет');
    assert.equal(repeat.total, 0, 'повтор вернул ранее начисленные 400 как «новые»');
  });

  await t.test('4.3 · разные ключи — две строки на уровень', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 20, 2);
    accrueLesson({ db, leadId: 20, lessonCostRub: 2000, eventKey: 'k1' });
    accrueLesson({ db, leadId: 20, lessonCostRub: 2000, eventKey: 'k2' });
    assert.deepEqual([sumLevel(db, 1), sumLevel(db, 2)], [
      { total: 800, count: 2 },
      { total: 40, count: 2 },
    ]);
  });

  await t.test('4.4 · один eventKey на двух заявках: ключ уникален в пределах заявки', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1);
    lead(db, 40, 1);
    lead(db, 41, 2);
    const first = accrueLesson({ db, leadId: 40, lessonCostRub: 2000, eventKey: 'shared' });
    assert.equal(first.level1.partner, 1);
    const second = accrueLesson({ db, leadId: 41, lessonCostRub: 2000, eventKey: 'shared' });
    assert.equal(second.alreadyExists, false, 'вторая заявка — новое начисление, а не повтор');
    assert.deepEqual(second.level1, { partner: 2, amount: 400, capped: false });
    assert.deepEqual(second.level2, { partner: 1, amount: 20, capped: false },
      '5 % второй заявки — пригласившему её владельца');
    assert.equal(financeSummary({ db, partnerId: 2 }).accrued, 400,
      'владелец второй заявки должен получить свои 20 %');
    assert.deepEqual([sumLevel(db, 1), sumLevel(db, 2)], [
      { total: 800, count: 2 },
      { total: 20, count: 1 },
    ]);
  });

  await t.test('4.5 · ключ с пробелами схлопывается с ключом без пробелов', () => {
    const db = makeDb();
    person(db, 1, 'A'); lead(db, 50, 1);
    accrueLesson({ db, leadId: 50, lessonCostRub: 2000, eventKey: ' dup ' });
    accrueLesson({ db, leadId: 50, lessonCostRub: 2000, eventKey: 'dup' });
    assert.equal(sumLevel(db, 1).count, 1);
  });

  await t.test('4.6 · частичный повтор: появился пригласивший — 5 % досчитывается', () => {
    const db = makeDb();
    person(db, 1, 'A'); lead(db, 60, 1);
    const first = accrueLesson({ db, leadId: 60, lessonCostRub: 2000, eventKey: 'partial' });
    assert.equal(first.level2, null);
    person(db, 2, 'B');
    db.run('UPDATE people SET ref = 2 WHERE id = 1');
    const second = accrueLesson({ db, leadId: 60, lessonCostRub: 2000, eventKey: 'partial' });
    assert.equal(second.alreadyExists, true);
    assert.equal(second.level2.amount, 20, 'ранее пропущенный второй уровень досчитан');
    assert.equal(second.total, 420);
    assert.equal(sumLevel(db, 2).count, 1);
  });
});

/* ------------------------------------------------------------------ */
/* Атака 5. Потолки                                                    */
/* ------------------------------------------------------------------ */

test('Атака 5. Потолки: 6 уроков по 2 000 ₽ и недостижимый потолок 5 %', async (t) => {
  await t.test('5.1 · 6 уроков: уровень 1 ровно 2 000 ₽, шестой — 0', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
    const results = [];
    for (let i = 0; i < 6; i += 1) {
      results.push(accrueLesson({ db, leadId: 10, lessonCostRub: 2000, eventKey: `L${i}` }));
    }
    assert.deepEqual(results.map((item) => item.level1.amount), [400, 400, 400, 400, 400, 0]);
    assert.equal(results[4].level1.capped, true);
    assert.equal(results[5].level1.capped, true);
    assert.deepEqual(sumLevel(db, 1), { total: 2000, count: 5 }, 'нулевые строки не пишутся');
  });

  await t.test('5.2 · уровень 2 = 5 % от комиссии: 100 ₽, а не 2 000 ₽', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 20, 2);
    for (let i = 0; i < 6; i += 1) {
      accrueLesson({ db, leadId: 20, lessonCostRub: 2000, eventKey: `M${i}` });
    }
    assert.deepEqual(sumLevel(db, 2), { total: 100, count: 5 });
    // Арифметика контракта: 5 % от потолка уровня 1 (2 000) = 100.
    assert.equal(Math.round(CAPS.level1 * RATES.level2), 100);
    assert.ok(sumLevel(db, 2).total < CAPS.level2,
      `потолок L2 (${CAPS.level2}) недостижим: максимум ${Math.round(CAPS.level1 * RATES.level2)} ₽ на ученика`);
  });

  await t.test('5.3 · 100 уроков по 2 000 ₽ не пробивают ни один потолок', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 30, 2);
    for (let i = 0; i < 100; i += 1) {
      accrueLesson({ db, leadId: 30, lessonCostRub: 2000, eventKey: `N${i}` });
    }
    assert.deepEqual([sumLevel(db, 1), sumLevel(db, 2)], [
      { total: 2000, count: 5 },
      { total: 100, count: 5 },
    ]);
  });

  await t.test('5.4 · два ученика: потолки независимы (4 000 / 200)', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); person(db, 3, 'C', 2);
    lead(db, 100, 2);
    lead(db, 101, 3);
    for (let i = 0; i < 5; i += 1) {
      accrueLesson({ db, leadId: 100, lessonCostRub: 2000, eventKey: `p${i}` });
      accrueLesson({ db, leadId: 101, lessonCostRub: 2000, eventKey: `q${i}` });
    }
    assert.deepEqual([sumLevel(db, 1), sumLevel(db, 2)], [
      { total: 4000, count: 10 },
      { total: 200, count: 10 },
    ]);
    assert.equal(db.get('SELECT SUM(amount) AS s FROM finance WHERE lead = 100 AND level = 1').s, 2000);
    assert.equal(db.get('SELECT SUM(amount) AS s FROM finance WHERE lead = 101 AND level = 1').s, 2000);
  });
});

/* ------------------------------------------------------------------ */
/* Атака 6. Выгрузка                                                   */
/* ------------------------------------------------------------------ */

test('Атака 6. Выгрузка: пустая база, без created_at, границы месяца, курсор', async (t) => {
  await t.test('6.1 · пустая база: только заголовок, batchId есть/нет по схеме', () => {
    const db = makeDb();
    const result = buildExport({ db, mode: 'full', now: '2026-12-14T12:00:00Z' });
    assert.equal(result.rows, 0);
    assert.equal(result.batchId, 1);
    assert.equal(result.csv, `\uFEFF${COLUMNS.join(';')}\r\n`);
    assert.equal(csvToRows(result.csv).length, 1);

    const raw = new DatabaseSync(':memory:');
    const noSchema = buildExport({ db: raw, mode: 'full', now: '2026-12-14T12:00:00Z' });
    assert.equal(noSchema.rows, 0);
    assert.equal(noSchema.batchId, null, 'таблицы exports нет — batchId null');
    assert.equal(csvToRows(noSchema.csv).length, 1);
  });

  await t.test('6.2 · full: заявка без created_at попадает с пустой датой', () => {
    const db = makeDb();
    person(db, 1, 'A');
    lead(db, 10, 1, { name: 'БезДаты', created_at: null });
    db.run("INSERT INTO finance(lead, amount, level, created_at, operation_key) VALUES(10, 400, 1, '2026-12-05T09:30:00.000Z', 'f10')");
    const result = buildExport({ db, mode: 'full', now: '2026-12-14T12:00:00Z' });
    const row = csvToRows(result.csv)[1];
    assert.equal(result.rows, 1);
    assert.equal(row[4], '10');
    assert.equal(row[5], 'БезДаты');
    assert.equal(row[10], '', 'дата выплаты пустая');
    assert.equal(row[7], '400');
  });

  await t.test('6.3 · month: заявка без created_at не должна попадать в месяц', () => {
    const db = makeDb();
    person(db, 1, 'A');
    lead(db, 10, 1, { name: 'БезДаты', created_at: null });
    db.run("INSERT INTO finance(lead, amount, level, created_at, operation_key) VALUES(10, 400, 1, '2026-12-05T09:30:00.000Z', 'f10')");
    const result = buildExport({ db, mode: 'month', now: '2026-12-14T12:00:00Z' });
    const leadIds = csvToRows(result.csv).slice(1).map((row) => row[4]);
    assert.deepEqual(leadIds, [], 'заявка без даты просочилась в месячную выгрузку через finance.created_at');
  });

  await t.test('6.4 · month: последняя секунда месяца и первая секунда следующего', () => {
    const db = makeDb();
    person(db, 1, 'A');
    lead(db, 20, 1, { name: 'last-second', created_at: '2026-11-30T20:59:59.999Z' });
    lead(db, 21, 1, { name: 'first-next', created_at: '2026-11-30T21:00:00.000Z' });
    db.run("INSERT INTO finance(lead, amount, level, created_at, operation_key) VALUES(20, 400, 1, '2026-11-30T20:59:59.999Z', 'b20')");
    db.run("INSERT INTO finance(lead, amount, level, created_at, operation_key) VALUES(21, 400, 1, '2026-11-30T21:00:00.000Z', 'b21')");

    const november = buildExport({ db, mode: 'month', now: '2026-11-30T20:59:59.999Z' });
    assert.deepEqual(csvToRows(november.csv).slice(1).map((row) => row[5]), ['last-second']);
    assert.equal(november.periodFrom, '2026-10-31T21:00:00.000Z', '1 ноября 00:00 МСК');

    const december = buildExport({ db, mode: 'month', now: '2026-11-30T21:00:00.000Z' });
    assert.deepEqual(csvToRows(december.csv).slice(1).map((row) => row[5]), ['first-next']);
    assert.equal(december.periodFrom, '2026-11-30T21:00:00.000Z', '1 декабря 00:00 МСК');
  });

  await t.test('6.5 · since после markExported: курсор, дельта 200/200', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 30, 1);
    accrueLesson({ db, leadId: 30, lessonCostRub: 2000, eventKey: 's1', now: '2026-12-10T10:00:00Z' });
    assert.equal(payoutLead({ db, leadId: 30, now: '2026-12-10T10:05:00Z' }).amount, 400);

    const first = buildExport({ db, mode: 'since', now: '2026-12-14T12:00:00Z' });
    assert.equal(first.rows, 1);
    assert.equal(first.periodFrom, null, 'курсора ещё не было');
    assert.equal(csvToRows(first.csv)[1][9], '400');
    markExported({ db, batchId: first.batchId, file: 'first.csv', now: '2026-12-14T12:00:30Z' });

    const empty = buildExport({ db, mode: 'since', now: '2026-12-14T12:02:00Z' });
    assert.equal(empty.rows, 0, 'повтор since не дублирует выгруженное');
    assert.equal(empty.periodFrom, '2026-12-14T12:00:00.000Z');

    accrueLesson({ db, leadId: 30, lessonCostRub: 1000, eventKey: 's2', now: '2026-12-14T12:01:00Z' });
    assert.equal(payoutLead({ db, leadId: 30, now: '2026-12-14T12:02:00Z' }).amount, 200);
    const delta = buildExport({ db, mode: 'since', now: '2026-12-14T12:03:00Z' });
    assert.equal(delta.rows, 1);
    const row = csvToRows(delta.csv)[1];
    assert.equal(row[6], '1000', 'база — только новый урок');
    assert.equal(row[7], '200', 'начислено20 — дельта');
    assert.equal(row[9], '200', 'выплачено — только новая выплата');
    assert.equal(delta.periodFrom, '2026-12-14T12:00:00.000Z');
  });

  await t.test('6.6 · since: выплата ровно в момент курсора не должна теряться', () => {
    const db = makeDb();
    person(db, 1, 'A'); lead(db, 40, 1);
    accrueLesson({ db, leadId: 40, lessonCostRub: 2000, eventKey: 'c1', now: '2026-12-10T10:00:00Z' });
    payoutLead({ db, leadId: 40, now: '2026-12-10T10:05:00Z' });
    const first = buildExport({ db, mode: 'since', now: '2026-12-14T12:00:00Z' });
    markExported({ db, batchId: first.batchId, file: 'first.csv', now: '2026-12-14T12:00:30Z' });

    // Выплата в ту же миллисекунду, что и created_at прошлой выгрузки.
    db.run("INSERT INTO payouts(lead, partner, amount, level, operation_key, paid_at) VALUES(40, 1, 100, 1, 'eq', '2026-12-14T12:00:00.000Z')");
    const result = buildExport({ db, mode: 'since', now: '2026-12-14T12:05:00Z' });
    assert.equal(result.rows, 1, 'выплата на границе курсора (строго >) исчезла из инкремента');
    assert.equal(csvToRows(result.csv)[1][9], '100');
  });

  await t.test('6.7 · since: выплата на 1 мс позже курсора попадает', () => {
    const db = makeDb();
    person(db, 1, 'A'); lead(db, 40, 1);
    accrueLesson({ db, leadId: 40, lessonCostRub: 2000, eventKey: 'd1', now: '2026-12-10T10:00:00Z' });
    payoutLead({ db, leadId: 40, now: '2026-12-10T10:05:00Z' });
    const first = buildExport({ db, mode: 'since', now: '2026-12-14T12:00:00Z' });
    markExported({ db, batchId: first.batchId, file: 'first.csv', now: '2026-12-14T12:00:30Z' });
    db.run("INSERT INTO payouts(lead, partner, amount, level, operation_key, paid_at) VALUES(40, 1, 50, 1, 'after', '2026-12-14T12:00:00.001Z')");
    const result = buildExport({ db, mode: 'since', now: '2026-12-14T12:05:00Z' });
    assert.equal(result.rows, 1);
    assert.equal(csvToRows(result.csv)[1][9], '50');
  });

  await t.test('6.8 · since: легаси-выплата без paid_at не попадает (ограничение)', () => {
    const db = makeDb();
    person(db, 1, 'A'); lead(db, 50, 1);
    db.run("INSERT INTO finance(lead, partner, amount, level, paid, paid_amount, operation_key) VALUES(50, 1, 400, 1, 1, 400, 'f50')");
    db.run("INSERT INTO payouts(lead, partner, amount, level, operation_key, paid_at) VALUES(50, 1, 400, 1, 'legacy', NULL)");
    const full = buildExport({ db, mode: 'full', now: '2026-12-14T12:00:00Z' });
    assert.equal(full.rows, 1);
    assert.equal(csvToRows(full.csv)[1][9], '400');
    markExported({ db, batchId: full.batchId, file: 'full.csv', now: '2026-12-14T12:00:30Z' });
    const since = buildExport({ db, mode: 'since', now: '2026-12-14T12:05:00Z' });
    assert.equal(since.rows, 0, 'без paid_at выплата не выбирается курсором — фиксируем ограничение');
  });
});

/* ------------------------------------------------------------------ */
/* Атака 7. CSV и XLSX                                                 */
/* ------------------------------------------------------------------ */

test('Атака 7. CSV/XLSX: ;, кавычки, перевод строки, формула, 5000 символов, эмодзи', async (t) => {
  await t.test('7.1 · CSV: разделитель, кавычки, перевод строки — обратимо', () => {
    assert.equal(csvField('a;b'), '"a;b"');
    assert.equal(csvField('say "hi"'), '"say ""hi"""');
    assert.equal(csvField('line1\nline2'), '"line1\nline2"');
    const values = ['a;b', 'say "hi"', 'line1\nline2'];
    const csv = `\uFEFF${['h1;h2', ...values.map((value) => `${csvField(value)};${csvField(value)}`)].join('\r\n')}\r\n`;
    const parsed = csvToRows(csv).slice(1);
    assert.deepEqual(parsed.map((row) => row[0]), values);
  });

  await t.test('7.2 · CSV: формула =1+1 и другие опасные префиксы', () => {
    assert.equal(csvField('=1+1'), "'=1+1");
    assert.equal(csvField('+7 999'), "'+7 999");
    assert.equal(csvField('-5'), "'-5");
    assert.equal(csvField('@user'), "'@user");
    assert.equal(csvField(400), '400', 'числа не экранируются');
  });

  await t.test('7.3 · CSV: 5000 символов и кириллица+эмодзи', () => {
    const long = 'x'.repeat(5000);
    assert.equal(csvField(long), long);
    const emoji = 'Кириллица 😀';
    assert.equal(csvField(emoji), emoji);
    const csv = `\uFEFF${['h1;h2', `${csvField(long)};${csvField(emoji)}`].join('\r\n')}\r\n`;
    const row = csvToRows(csv)[1];
    assert.equal(row[0].length, 5000);
    assert.equal(row[0], long);
    assert.equal(row[1], emoji);
  });

  await t.test('7.4 · XLSX: 6 частей ZIP, значения и XML-экранирование', () => {
    const long = 'y'.repeat(5000);
    const buffer = buildXlsx({
      rows: [
        ['a & b < c > d "q"', long, 'Кириллица 😀', 'line1\nline2', '=1+1'],
      ],
    });
    assert.ok(Buffer.isBuffer(buffer));
    assert.equal(buffer.subarray(0, 4).toString('hex'), '504b0304', 'сигнатура ZIP');
    const files = unzip(buffer);
    assert.equal(files.size, 6);
    const sheet = files.get('xl/worksheets/sheet1.xml').toString('utf8');
    assert.ok(sheet.startsWith('<?xml'));
    assert.ok(sheet.includes('&amp;'));
    assert.ok(sheet.includes('&lt;'));
    assert.ok(sheet.includes('&gt;'));
    assert.ok(sheet.includes('&quot;q&quot;'));
    assert.ok(sheet.includes(long), '5000 символов не обрезаны');
    assert.ok(sheet.includes('Кириллица 😀'));
    assert.ok(sheet.includes('line1\nline2'));
    assert.ok(!/<f>/.test(sheet), 'формулы не пишутся');
    assert.ok(sheet.includes('t="inlineStr"'), 'строка «=1+1» — текст, а не формула');
  });

  await t.test('7.5 · XLSX: управляющие символы не должны делать XML невалидным', () => {
    const buffer = buildXlsx({ rows: [['bad\u0001name\u000b\u000c']] });
    const sheet = unzip(buffer).get('xl/worksheets/sheet1.xml').toString('utf8');
    assert.ok(
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(sheet),
      'в sheet1.xml остались символы U+0001/U+000B — Excel такой файл не откроет',
    );
  });
});

/* ------------------------------------------------------------------ */
/* Атака 8. SQL-инъекция                                               */
/* ------------------------------------------------------------------ */

test('Атака 8. SQL-инъекция в имени и eventKey', async (t) => {
  const EVIL = "'); DROP TABLE people;--";

  await t.test('8.1 · имя участника сохраняется как текст, таблица жива', () => {
    const db = makeDb();
    person(db, 1, 'A');
    person(db, 2, EVIL);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM people').c, 2);
    assert.equal(db.get('SELECT name FROM people WHERE id = 2').name, EVIL);
    const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name);
    for (const table of ['people', 'leads', 'finance', 'payouts', 'exports', 'logs']) {
      assert.ok(tables.includes(table), `таблица ${table} исчезла`);
    }
  });

  await t.test('8.2 · имя ученика с инъекцией выгружается и парсится обратно', () => {
    const db = makeDb();
    person(db, 1, 'A');
    lead(db, 10, 1, { name: EVIL });
    db.run("INSERT INTO finance(lead, amount, level, operation_key) VALUES(10, 400, 1, 'f10')");
    const result = buildExport({ db, mode: 'full', now: '2026-12-14T12:00:00Z' });
    assert.equal(result.rows, 1);
    const row = csvToRows(result.csv)[1];
    assert.equal(row[5], EVIL);
    assert.ok(result.csv.includes(`"${EVIL}"`), 'поле с ; взято в кавычки');
    assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'people'"));
  });

  await t.test('8.3 · eventKey с инъекцией остаётся ключом, а не SQL', () => {
    const db = makeDb();
    person(db, 1, 'A'); lead(db, 20, 1);
    const key = "'); DROP TABLE finance;--";
    const result = accrueLesson({ db, leadId: 20, lessonCostRub: 2000, eventKey: key });
    assert.equal(result.ok, true);
    assert.equal(db.get('SELECT operation_key FROM finance WHERE level = 1').operation_key, key);
    assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'finance'"));
  });
});

/* ------------------------------------------------------------------ */
/* Атака 9. Повторная миграция                                         */
/* ------------------------------------------------------------------ */

test('Атака 9. Повторный migrate на базе с данными', async (t) => {
  const LEGACY_DDL = `
    CREATE TABLE people(id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, ref INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE leads(id INTEGER PRIMARY KEY, partner INTEGER NOT NULL, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, username TEXT, comment TEXT NOT NULL, status TEXT DEFAULT 'новая');
    CREATE TABLE finance(lead INTEGER PRIMARY KEY, amount INTEGER NOT NULL CHECK(amount > 0), paid INTEGER DEFAULT 0);
    INSERT INTO people(id, tg, name) VALUES(1, 11, 'A');
    INSERT INTO leads(id, partner, tg, name, comment) VALUES(10, 1, 12, 'У', 'к');
    INSERT INTO finance(lead, amount, paid) VALUES(10, 2000, 0);
  `;
  const snapshot = (raw) => JSON.stringify({
    people: raw.prepare('SELECT id, tg, name, ref FROM people ORDER BY id').all(),
    leads: raw.prepare('SELECT id, partner, tg, name, comment, status FROM leads ORDER BY id').all(),
    finance: raw.prepare('SELECT lead, partner, amount, level, operation_key, paid, paid_amount, base FROM finance ORDER BY lead, level').all(),
    version: raw.prepare('PRAGMA user_version').get(),
  });

  await t.test('9.1 · migrate дважды: данные и версия не меняются', () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec(LEGACY_DDL);
    const first = migrate(raw);
    assert.equal(first.from, 0);
    assert.equal(first.to, LATEST);
    assert.deepEqual(first.versions, MIGRATIONS.map((migration) => migration.version));
    const migrated = raw.prepare('SELECT lead, partner, amount, level, paid_amount FROM finance').get();
    assert.deepEqual(
      { ...migrated },
      { lead: 10, partner: 1, amount: 2000, level: 1, paid_amount: 0 },
      'строка finance сохранена, partner подставлен из заявки',
    );

    const before = snapshot(raw);
    const second = migrate(raw);
    assert.equal(second.count, 0);
    assert.equal(second.to, LATEST);
    assert.equal(snapshot(raw), before, 'второй migrate изменил данные');

    raw.prepare("INSERT INTO finance(lead, partner, amount, level, operation_key, paid, paid_amount) VALUES(10, 1, 400, 1, 'new', 0, 0)").run();
    assert.equal(migrate(raw).count, 0);
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM finance').get().c, 2);
  });

  await t.test('9.2 · пустая база: migrate создаёт схему', () => {
    const raw = new DatabaseSync(':memory:');
    const result = migrate(raw);
    assert.equal(result.count, MIGRATIONS.length);
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    for (const table of ['people', 'leads', 'finance', 'payouts', 'exports', 'logs']) {
      assert.ok(tables.includes(table), `нет таблицы ${table}`);
    }
    assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    // Новая people-нумерация начинается с 100, как в bot.mjs (INSERT OR IGNORE sqlite_sequence).
    const inserted = raw.prepare('INSERT INTO people(tg, name) VALUES(501, ?)').run('Первый');
    assert.equal(Number(inserted.lastInsertRowid), 100);
  });

  await t.test('9.3 · база с user_version=3 без таблиц: migrate чинит (фикс 01:29)', () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec('PRAGMA user_version = 3');
    const result = migrate(raw);
    assert.equal(result.count, MIGRATIONS.length, 'лживая версия сброшена, миграции применены');
    const people = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'people'").get();
    assert.ok(people, 'схема создана, несмотря на user_version=3');
    raw.prepare('INSERT INTO people(tg, name) VALUES(1, ?)').run('после починки');
    assert.equal(raw.prepare('SELECT COUNT(*) AS c FROM people').get().c, 1);
  });
});

/* ------------------------------------------------------------------ */
/* Атака 10. payoutLead                                                */
/* ------------------------------------------------------------------ */

test('Атака 10. payoutLead: без начислений, повтор и битые строки', async (t) => {
  await t.test('10.1 · без начислений — 0 ₽ и повторный 0', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 10, 2);
    assert.deepEqual(payoutLead({ db, leadId: 10 }), { ok: true, amount: 0, rows: [] });
    assert.deepEqual(payoutLead({ db, leadId: 10 }), { ok: true, amount: 0, rows: [] });
    assert.equal(db.get('SELECT COUNT(*) AS c FROM payouts').c, 0);
  });

  await t.test('10.2 · выплата 420 ₽ обоим уровням, повтор — 0 и без дублей', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 20, 2);
    accrueLesson({ db, leadId: 20, lessonCostRub: 2000, eventKey: 'p1', now: '2026-12-10T10:00:00Z' });
    const first = payoutLead({ db, leadId: 20, now: '2026-12-10T10:05:00Z' });
    assert.equal(first.ok, true);
    assert.equal(first.amount, 420);
    assert.deepEqual(first.rows, [
      { partner: 2, amount: 400, level: 1 },
      { partner: 1, amount: 20, level: 2 },
    ]);
    const repeat = payoutLead({ db, leadId: 20, now: '2026-12-10T10:06:00Z' });
    assert.equal(repeat.amount, 0);
    assert.deepEqual(repeat.rows, []);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM payouts').c, 2, 'дублей выплат нет');
    assert.deepEqual(financeSummary({ db, partnerId: 1 }), {
      accrued: 20, pending: 0, paid: 20,
      level1: { accrued: 0, pending: 0, paid: 0 },
      level2: { accrued: 20, pending: 0, paid: 20 },
    });
  });

  await t.test('10.3 · частично выплаченная строка — платим только остаток', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 2, 'B', 1); lead(db, 30, 2);
    accrueLesson({ db, leadId: 30, lessonCostRub: 1000, eventKey: 'part' });
    db.run("UPDATE finance SET paid = 1, paid_amount = 100 WHERE level = 1");
    const result = payoutLead({ db, leadId: 30 });
    assert.equal(result.amount, 110, '100 ₽ остатка L1 + 10 ₽ L2');
    assert.deepEqual(result.rows, [
      { partner: 2, amount: 100, level: 1 },
      { partner: 1, amount: 10, level: 2 },
    ]);
    assert.equal(payoutLead({ db, leadId: 30 }).amount, 0);
  });

  await t.test('10.4 · битая строка L2 пропускается, L1 выплачивается', () => {
    const db = makeDb();
    person(db, 1, 'A'); person(db, 3, 'C'); lead(db, 40, 3); // у C нет пригласившего
    db.run("INSERT INTO finance(lead, partner, amount, level, operation_key) VALUES(40, 3, 400, 1, 'l1')");
    db.run("INSERT INTO finance(lead, partner, amount, level, operation_key) VALUES(40, NULL, 20, 2, 'l1#l2')");

    const result = payoutLead({ db, leadId: 40 });
    assert.equal(result.ok, true);
    assert.equal(result.amount, 400, 'уровень 1 должен быть выплачен, а битый L2 — пропущен');
    assert.deepEqual(result.rows, [{ partner: 3, amount: 400, level: 1 }]);
    assert.equal(db.get('SELECT COUNT(*) AS c FROM payouts').c, 1);
    assert.equal(db.get("SELECT paid FROM finance WHERE level = 1").paid, 1);
    assert.equal(db.get("SELECT paid FROM finance WHERE level = 2").paid, 0, 'битая строка не оплачена');
    assert.equal(payoutLead({ db, leadId: 40 }).amount, 0, 'повтор не платит второй раз');
  });

  await t.test('10.5 · несуществующая заявка и неверный leadId', () => {
    const db = makeDb();
    const missing = payoutLead({ db, leadId: 999 });
    assert.equal(missing.ok, false);
    assert.equal(missing.amount, 0);
    assert.match(missing.error, /заявка не найдена/);
    assert.throws(() => payoutLead({ db, leadId: 0 }), /leadId/);
    assert.throws(() => payoutLead({ db, leadId: 1.5 }), /leadId/);
  });
});
