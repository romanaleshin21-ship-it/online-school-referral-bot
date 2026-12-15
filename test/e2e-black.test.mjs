/**
 * test/e2e-black.test.mjs — НЕЗАВИСИМЫЕ black-box тесты по ТЗ.
 *
 * Написаны по docs/SPEC.md и docs/CONTRACTS.md, а не по коду продукта.
 * Проверяются только публичные точки входа:
 *   - `node bot.mjs --self-test` (SPEC п. 12) на временной БД + прямой SQL;
 *   - lib/db.mjs: openDb/migrate/maskPhone/maskRequisites;
 *   - lib/finance.mjs: accrueLesson/payoutLead/financeSummary/referralTree;
 *   - lib/export.mjs: buildExport/markExported.
 *
 * Запуск: node --test test/e2e-black.test.mjs
 * Зависимости: только node:*.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openDb, migrate, maskPhone, maskRequisites } from '../lib/db.mjs';
import { accrueLesson, payoutLead, financeSummary, referralTree } from '../lib/finance.mjs';
import { buildExport, markExported, COLUMNS } from '../lib/export.mjs';
import {
  freshDb,
  addPerson,
  addLead,
  addAccrual,
  addPayout,
  parseCsv,
  cell,
  runBotSelfTest,
} from './helpers-black.mjs';

/* ------------------------------------------------------------------ */
/* 0. Общие фикстуры                                                   */
/* ------------------------------------------------------------------ */

/** Участник 100 (владелец заявки) приглашён участником 99. */
function twoLevels() {
  const h = freshDb();
  addPerson(h, { id: 99, name: 'Вера' });
  addPerson(h, { id: 100, name: 'Анна', ref: 99 });
  addLead(h, { id: 1, partner: 100, name: 'Ученик' });
  return h;
}

/** Участник 100 с реквизитами, заявка 1, урок 2 000 ₽, выплата. */
function exportFixture({
  phone = '+7 999 123-45-67',
  payout = null,
  payoutCard = '4276 1234 5678 9012',
  payoutBank = 'Сбербанк',
} = {}) {
  const h = freshDb();
  addPerson(h, {
    id: 99, name: 'Вера', phone: '+7 999 111-22-33',
    payout: null, payoutCard: '4276 1111 2222 3333', payoutBank: 'Тинькофф',
  });
  addPerson(h, { id: 100, name: 'Анна', ref: 99, phone, payout, payoutCard, payoutBank });
  addLead(h, { id: 1, partner: 100, name: 'Ученик', createdAt: '2026-12-02T09:00:00.000Z' });
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:a', now: '2026-12-02T09:30:00Z' });
  payoutLead({ db: h.db, leadId: 1, now: '2026-12-02T10:05:00Z' });
  return h;
}

const fullExportNow = new Date('2026-12-03T12:00:00Z');

let botRun;
before(() => {
  botRun = runBotSelfTest();
});
after(() => {
  botRun?.cleanup();
});

function botDb() {
  assert.equal(
    botRun.status,
    0,
    `node bot.mjs --self-test завершился кодом ${botRun.status}\nstdout: ${botRun.stdout}\nstderr: ${botRun.stderr}`,
  );
  return new DatabaseSync(botRun.dbPath, { readOnly: true });
}

/* ------------------------------------------------------------------ */
/* 1. Регистрация по реферальной ссылке (e2e через --self-test)         */
/* ------------------------------------------------------------------ */

test('e2e: регистрация по /start ref_100 закрепляет пригласившего, телефон и реквизиты', () => {
  const db = botDb();
  const person = db.prepare('SELECT * FROM people WHERE tg = ?').get(31);
  assert.ok(person, 'участник, пришедший по ссылке, должен быть создан');
  assert.equal(person.ref, 100, 'пригласивший закрепляется автоматически по ссылке');
  assert.equal(person.id >= 100, true, 'нумерация участников начинается с 100');
  assert.equal(person.phone, '+79991112233', 'телефон сохраняется полностью (цифры)');
  assert.equal(person.payout_card, '4276123456789012', 'номер карты сохраняется');
  assert.equal(person.payout_bank, 'Сбербанк', 'банк сохраняется');
  db.close();
});

test('e2e: повторный вход тем же Telegram ID не создаёт дубликат участника', () => {
  const db = botDb();
  const same = db.prepare('SELECT count(*) AS n FROM people WHERE tg = ?').get(12);
  const totals = db.prepare('SELECT count(*) AS rows, count(DISTINCT tg) AS tgs FROM people').get();
  assert.equal(same.n, 1, 'на один Telegram ID — одна строка people');
  assert.equal(totals.rows, totals.tgs, 'дубликатов по tg нет');
  assert.equal(totals.rows, 3, 'self-test создаёт ровно трёх участников: 100, 101 и 103');
  db.close();
});

test('e2e: у каждого участника уникальный номер, начиная с 100', () => {
  const db = botDb();
  const rows = db.prepare('SELECT id FROM people ORDER BY id').all();
  const ids = rows.map(row => Number(row.id));
  assert.deepEqual(ids, [...new Set(ids)], 'номера участников уникальны');
  assert.equal(Math.min(...ids), 100, 'первый участник получает №100');
  db.close();
});

/* ------------------------------------------------------------------ */
/* 2. Второй уровень: 5 % от комиссии, а не от стоимости урока          */
/* ------------------------------------------------------------------ */

test('второй уровень: урок 2 000 ₽ → 400 ₽ владельцу заявки и 20 ₽ пригласившему', () => {
  const h = twoLevels();
  const result = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:a' });

  assert.equal(result.ok, true);
  assert.deepEqual(result.level1, { partner: 100, amount: 400, capped: false });
  assert.deepEqual(result.level2, { partner: 99, amount: 20, capped: false });
  assert.equal(result.total, 420, '400 + 20 = 420 ₽');

  const rows = h.all('SELECT lead, partner, amount, level, operation_key FROM finance ORDER BY level');
  assert.equal(rows.length, 2, 'ровно две строки: уровень 1 и уровень 2');
  assert.equal(rows[0].partner, 100);
  assert.equal(rows[0].amount, 400);
  assert.equal(rows[0].level, 1);
  assert.equal(rows[1].partner, 99);
  assert.equal(rows[1].amount, 20);
  assert.equal(rows[1].level, 2);
  assert.equal(rows[1].operation_key, 'lesson:1:a#l2', 'у второго уровня свой ключ идемпотентности');
});

test('второй уровень считается от комиссии, а не от стоимости: 5 000 ₽ → 1 000 ₽ и 50 ₽', () => {
  const h = twoLevels();
  const result = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 5000, eventKey: 'lesson:1:b' });
  assert.equal(result.level1.amount, 1000, '20 % от 5 000 ₽');
  assert.equal(result.level2.amount, 50, '5 % от 1 000 ₽ комиссии, а не 250 ₽ от стоимости урока');
});

test('третий уровень не начисляется: цепочка 98←99←100 даёт только 400 ₽ и 20 ₽', () => {
  const h = freshDb();
  addPerson(h, { id: 98, name: 'Ольга' });
  addPerson(h, { id: 99, name: 'Вера', ref: 98 });
  addPerson(h, { id: 100, name: 'Анна', ref: 99 });
  addLead(h, { id: 1, partner: 100 });

  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:c' });

  const rows = h.all('SELECT partner, amount, level FROM finance ORDER BY level');
  assert.equal(rows.length, 2, 'третьего уровня быть не должно');
  assert.deepEqual(rows.map(row => Number(row.partner)), [100, 99]);
  assert.equal(h.get('SELECT COALESCE(SUM(amount), 0) AS n FROM finance WHERE partner = 98').n, 0);
});

test('потолок 2 000 ₽: пять уроков по 2 000 ₽ дают ровно 2 000 ₽, шестой — 0 ₽', () => {
  const h = twoLevels();
  const amounts = [];
  for (let i = 1; i <= 5; i += 1) {
    const result = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: `lesson:1:${i}` });
    amounts.push(result.level1.amount);
  }
  assert.deepEqual(amounts, [400, 400, 400, 400, 400]);
  assert.equal(h.get('SELECT SUM(amount) AS n FROM finance WHERE lead = 1 AND level = 1').n, 2000);

  const sixth = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:6' });
  assert.equal(sixth.level1.amount, 0, 'после потолка начисление равно нулю');
  assert.equal(sixth.level1.capped, true, 'потолок помечается флагом capped');
  assert.equal(h.get('SELECT COUNT(*) AS n FROM finance WHERE lead = 1 AND level = 1').n, 5, 'нулевая строка не пишется');
  assert.equal(h.get('SELECT SUM(amount) AS n FROM finance WHERE lead = 1 AND level = 1').n, 2000);
});

test('потолок второго уровня считается отдельно: 5 % не срезаются достигнутым потолком 20 %', () => {
  const h = twoLevels();
  for (let i = 1; i <= 5; i += 1) {
    accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: `lesson:1:${i}` });
  }
  const level1 = h.get('SELECT SUM(amount) AS n FROM finance WHERE lead = 1 AND level = 1').n;
  const level2 = h.get('SELECT SUM(amount) AS n FROM finance WHERE lead = 1 AND level = 2').n;
  assert.equal(level1, 2000, 'первый уровень упёрся в 2 000 ₽');
  assert.equal(level2, 100, 'второй уровень живёт по своему лимиту: 5 × 20 ₽');
});

test('потолок 2 000 ₽ считается на каждого ученика: два ученика одного партнёра → 4 000 ₽', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' });
  addLead(h, { id: 1, partner: 100 });
  addLead(h, { id: 2, partner: 100, tg: 800002 });

  for (const leadId of [1, 2]) {
    for (let i = 1; i <= 6; i += 1) {
      accrueLesson({ db: h.db, leadId, lessonCostRub: 2000, eventKey: `lesson:${leadId}:${i}` });
    }
  }

  const perLead = h.all('SELECT lead, SUM(amount) AS total FROM finance WHERE level = 1 GROUP BY lead ORDER BY lead');
  assert.deepEqual(perLead.map(row => Number(row.total)), [2000, 2000], 'потолок применяется к каждому ученику');
  assert.equal(h.get('SELECT SUM(amount) AS n FROM finance WHERE level = 1').n, 4000);
});

/* ------------------------------------------------------------------ */
/* 3. Идемпотентность начисления                                       */
/* ------------------------------------------------------------------ */

test('идемпотентность: повтор с тем же eventKey не создаёт строк и возвращает alreadyExists', () => {
  const h = twoLevels();
  const first = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:dup' });
  assert.equal(first.alreadyExists, false);

  const second = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:dup' });
  assert.equal(second.alreadyExists, true);
  assert.equal(second.total, 0, 'повтор ничего не начисляет');
  assert.equal(second.level1, null);
  assert.equal(second.level2, null);
  assert.equal(h.get('SELECT COUNT(*) AS n FROM finance').n, 2, 'строк по-прежнему две');
});

test('идемпотентность: повтор с тем же ключом и другой суммой не пересчитывает начисление', () => {
  const h = twoLevels();
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:same' });
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 9000, eventKey: 'lesson:1:same' });

  const rows = h.all('SELECT amount, level FROM finance ORDER BY level');
  assert.deepEqual(rows.map(row => Number(row.amount)), [400, 20], 'сумма осталась от первого вызова');
});

test('идемпотентность: частичный повтор досчитывает только недостающий второй уровень', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' }); // пригласившего ещё нет
  addLead(h, { id: 1, partner: 100 });

  const first = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:late' });
  assert.equal(first.level1.amount, 400);
  assert.equal(first.level2, null, 'без people.ref второго уровня нет');

  addPerson(h, { id: 99, name: 'Вера' });
  h.run('UPDATE people SET ref = 99 WHERE id = 100');

  const second = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:late' });
  assert.equal(second.alreadyExists, true, 'повтор распознан как повтор');
  assert.equal(second.level2.amount, 20, 'досчитаны только 5 %');
  assert.equal(h.get('SELECT SUM(amount) AS n FROM finance WHERE level = 1').n, 400, 'первый уровень повторно не начислен');
  assert.equal(h.get('SELECT SUM(amount) AS n FROM finance WHERE level = 2').n, 20);
  assert.equal(h.get('SELECT COUNT(*) AS n FROM finance').n, 2);
});

test('идемпотентность: разные eventKey дают отдельные начисления (2 урока → 800 ₽ и 40 ₽)', () => {
  const h = twoLevels();
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:one' });
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:two' });

  assert.equal(h.get('SELECT SUM(amount) AS n FROM finance WHERE level = 1').n, 800);
  assert.equal(h.get('SELECT SUM(amount) AS n FROM finance WHERE level = 2').n, 40);
  assert.equal(h.get('SELECT COUNT(*) AS n FROM finance').n, 4);
});

/* ------------------------------------------------------------------ */
/* 4. Циклы и самопривязка                                             */
/* ------------------------------------------------------------------ */

test('самопривязка A→A не даёт начисления второго уровня', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' });
  h.run('UPDATE people SET ref = 100 WHERE id = 100');
  addLead(h, { id: 1, partner: 100 });

  const result = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:self' });
  assert.equal(result.level1.amount, 400);
  assert.equal(result.level2, null, 'A→A не должно давать 5 %');
  assert.equal(h.get('SELECT COUNT(*) AS n FROM finance WHERE level = 2').n, 0);
});

test('цикл A→B→A не даёт начисления второго уровня', () => {
  const h = freshDb();
  addPerson(h, { id: 200, name: 'A' });
  addPerson(h, { id: 201, name: 'B' });
  h.run('UPDATE people SET ref = 201 WHERE id = 200');
  h.run('UPDATE people SET ref = 200 WHERE id = 201');
  addLead(h, { id: 10, partner: 200 });

  const result = accrueLesson({ db: h.db, leadId: 10, lessonCostRub: 2000, eventKey: 'lesson:10:cycle' });

  assert.equal(result.level1.amount, 400, 'первый уровень остаётся');
  assert.equal(result.level2, null, 'в цикле A→B→A второй уровень начисляться не должен');
  assert.equal(
    h.get('SELECT COUNT(*) AS n FROM finance WHERE level = 2 AND lead = 10').n,
    0,
    'в finance не должно быть строки 5 % по циклу',
  );
});

test('без пригласившего второй уровень не начисляется', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' });
  addLead(h, { id: 1, partner: 100 });

  const result = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:noref' });
  assert.equal(result.level1.amount, 400);
  assert.equal(result.level2, null);
  assert.equal(h.get('SELECT COUNT(*) AS n FROM finance').n, 1);
});

test('дерево приглашений: видны два уровня, третий не показывается', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'A' });
  addPerson(h, { id: 101, name: 'B', ref: 100 });
  addPerson(h, { id: 102, name: 'C', ref: 101 });
  addPerson(h, { id: 103, name: 'D', ref: 102 });

  const tree = referralTree({ db: h.db, partnerId: 100 });
  assert.deepEqual(tree.level1.map(person => person.id), [101], 'первый уровень — кого пригласил я');
  assert.deepEqual(tree.level2.map(person => [person.id, person.via]), [[102, 101]], 'второй уровень — кого пригласили они');
  assert.equal(JSON.stringify(tree).includes('103'), false, 'третий уровень не отдаётся');
});

/* ------------------------------------------------------------------ */
/* 5. Выплаты и сводка                                                 */
/* ------------------------------------------------------------------ */

test('выплата: 420 ₽ по заявке обоим уровням, повторная выплата — 0 ₽', () => {
  const h = twoLevels();
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:pay' });

  const before = financeSummary({ db: h.db, partnerId: 99 });
  assert.equal(before.pending, 20, 'у пригласившего ожидает 20 ₽');

  const pay = payoutLead({ db: h.db, leadId: 1, now: '2026-12-05T10:00:00Z' });
  assert.equal(pay.ok, true);
  assert.equal(pay.amount, 420, '400 ₽ + 20 ₽');
  assert.deepEqual(pay.rows.map(row => [row.partner, row.amount, row.level]), [[100, 400, 1], [99, 20, 2]]);

  const again = payoutLead({ db: h.db, leadId: 1, now: '2026-12-05T11:00:00Z' });
  assert.equal(again.amount, 0, 'повторно та же заявка не выплачивается');
  assert.equal(again.rows.length, 0);
  assert.equal(h.get('SELECT COUNT(*) AS n FROM payouts').n, 2, 'строк выплат по-прежнему две');

  const owner = financeSummary({ db: h.db, partnerId: 100 });
  assert.deepEqual([owner.accrued, owner.pending, owner.paid], [400, 0, 400]);
  const inviter = financeSummary({ db: h.db, partnerId: 99 });
  assert.deepEqual([inviter.accrued, inviter.pending, inviter.paid], [20, 0, 20]);
});

/* ------------------------------------------------------------------ */
/* 6. Выгрузка: полная, месяц, с последней                             */
/* ------------------------------------------------------------------ */

test('выгрузка: заголовок и строка на пару заявка×получатель (20 % и 5 % — разные строки)', () => {
  const h = exportFixture();
  const result = buildExport({ db: h, mode: 'full', now: fullExportNow });
  const rows = parseCsv(result.csv);
  const header = rows[0];

  assert.deepEqual(header, COLUMNS, 'заголовок совпадает с контрактом');
  assert.equal(result.rows, 2, 'два получателя — две строки');
  assert.equal(rows.length, 3, 'заголовок + две строки');

  const inviter = rows.find(row => cell(row, header, 'участник') === '99');
  const owner = rows.find(row => cell(row, header, 'участник') === '100');
  assert.equal(cell(inviter, header, 'начислено5'), '20');
  assert.equal(cell(inviter, header, 'начислено20'), '');
  assert.equal(cell(owner, header, 'начислено20'), '400');
  assert.equal(cell(owner, header, 'начислено5'), '');
  assert.equal(cell(owner, header, 'заявка'), '1');
  assert.equal(cell(owner, header, 'выплачено'), '400');
});

test('выгрузка: UTF-8 BOM, CRLF и разделитель «;»', () => {
  const h = exportFixture();
  const { csv } = buildExport({ db: h, mode: 'full', now: fullExportNow });

  assert.equal(csv.charCodeAt(0), 0xfeff, 'файл начинается с BOM');
  assert.equal(csv.endsWith('\r\n'), true, 'строки заканчиваются CRLF');
  assert.equal(csv.slice(1).split('\r\n')[0], COLUMNS.join(';'), 'разделитель — точка с запятой');
});

test('выгрузка: телефон и реквизиты замаскированы, полных значений в файле нет', () => {
  const h = exportFixture();
  const { csv } = buildExport({ db: h, mode: 'full', now: fullExportNow });
  const rows = parseCsv(csv);
  const header = rows[0];
  const owner = rows.find(row => cell(row, header, 'участник') === '100');

  assert.equal(
    cell(owner, header, 'телефон'),
    "'+7 999 ***-**-67",
    'маска телефона: видны первые 4 и последние 2 цифры, апостроф — защита от формулы',
  );
  const requisites = cell(owner, header, 'реквизиты');
  assert.equal(requisites.startsWith('4276 **** **** 9012'), true, 'номер карты замаскирован');
  assert.equal(requisites.includes('Сбербанк'), true, 'банк указан рядом с картой');
  assert.equal(csv.includes('+7 999 123-45-67'), false, 'полного телефона в файле нет');
  assert.equal(csv.includes('4276 1234 5678 9012'), false, 'полных реквизитов в файле нет');
  assert.equal(csv.includes('4276123456789012'), false, 'слитных цифр карты в файле нет');
});

test('выгрузка: реквизиты из старой колонки payout тоже маскируются', () => {
  const h = exportFixture({ payoutCard: null, payoutBank: null, payout: '4276 1234 5678 9012' });
  const { csv } = buildExport({ db: h, mode: 'full', now: fullExportNow });
  const rows = parseCsv(csv);
  const owner = rows.find(row => cell(row, rows[0], 'участник') === '100');

  assert.equal(cell(owner, rows[0], 'реквизиты'), '4276 **** **** 9012', 'легаси-поле payout маскируется');
  assert.equal(csv.includes('4276 1234 5678 9012'), false);
});

test('маскирование: публичные maskPhone/maskRequisites дают маску из контракта', () => {
  assert.equal(maskPhone('+7 999 123-45-67'), '+7 999 ***-**-67');
  assert.equal(maskRequisites('4276 1234 5678 9012'), '4276 **** **** 9012');
});

test('выгрузка за месяц: граница месяца по Europe/Moscow (01.12 00:30 МСК входит, 30.11 23:30 — нет)', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' });
  addLead(h, { id: 41, partner: 100, name: 'Ноябрь', createdAt: null });
  addLead(h, { id: 42, partner: 100, name: 'Декабрь', createdAt: null, tg: 800042 });

  // 30.11.2026 23:30 МСК = 2026-11-30T20:30Z — ещё ноябрь.
  addAccrual(h, { lead: 41, partner: 100, amount: 400, paid: 1, paidAmount: 400, paidAt: '2026-11-30T20:30:00.000Z' });
  addPayout(h, { lead: 41, partner: 100, amount: 400, paidAt: '2026-11-30T20:30:00.000Z' });
  // 01.12.2026 00:30 МСК = 2026-11-30T21:30Z — уже декабрь.
  addAccrual(h, { lead: 42, partner: 100, amount: 400, paid: 1, paidAmount: 400, paidAt: '2026-11-30T21:30:00.000Z' });
  addPayout(h, { lead: 42, partner: 100, amount: 400, paidAt: '2026-11-30T21:30:00.000Z' });

  const result = buildExport({ db: h, mode: 'month', now: new Date('2026-12-14T12:00:00Z') });
  const rows = parseCsv(result.csv);
  const monthRow = rows[1];

  assert.equal(result.periodFrom, '2026-11-30T21:00:00.000Z', 'начало месяца — 01.12 00:00 МСК');
  assert.equal(result.rows, 1, 'в декабрь попадает только одна заявка');
  assert.equal(cell(monthRow, rows[0], 'заявка'), '42');
  assert.equal(cell(monthRow, rows[0], 'дата_выплаты'), '01.12.2026 00:30', 'время печатается по Москве');
});

test('выгрузка за месяц: заявки без дат исключены', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' });
  addLead(h, { id: 50, partner: 100, name: 'Без даты', createdAt: null });
  addAccrual(h, { lead: 50, partner: 100, amount: 400, paid: 0, paidAmount: 0 });

  const result = buildExport({ db: h, mode: 'month', now: new Date('2026-12-14T12:00:00Z') });
  assert.equal(result.rows, 0, 'в месячную выгрузку записи без даты не попадают');
});

test('полная выгрузка включает заявки без даты — дата выплаты пустая', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' });
  addLead(h, { id: 51, partner: 100, name: 'Без даты', createdAt: null });
  addAccrual(h, { lead: 51, partner: 100, amount: 400, paid: 0, paidAmount: 0 });

  const result = buildExport({ db: h, mode: 'full', now: new Date('2026-12-14T12:00:00Z') });
  const rows = parseCsv(result.csv);
  assert.equal(result.rows, 1, 'полная выгрузка берёт всё');
  assert.equal(cell(rows[1], rows[0], 'дата_выплаты'), '', 'у заявки без даты колонка пустая');
  assert.equal(cell(rows[1], rows[0], 'начислено20'), '400');
});

test('выгрузка «с последней»: после полной выгрузки повторный since пуст', () => {
  const h = exportFixture();
  const full = buildExport({ db: h, mode: 'full', now: fullExportNow });
  markExported({ db: h, batchId: full.batchId, file: full.fileName, now: fullExportNow });

  const since = buildExport({ db: h, mode: 'since', now: new Date('2026-12-03T12:10:00Z') });
  assert.equal(since.rows, 0, 'уже выгруженные строки не повторяются');
});

test('выгрузка «с последней»: новая выплата по новой заявке попадает ровно одной строкой', () => {
  const h = exportFixture();
  const full = buildExport({ db: h, mode: 'full', now: fullExportNow });
  markExported({ db: h, batchId: full.batchId, file: full.fileName, now: fullExportNow });

  addLead(h, { id: 2, partner: 100, name: 'Второй', createdAt: '2026-12-11T09:00:00.000Z', tg: 800002 });
  addAccrual(h, { lead: 2, partner: 100, amount: 400, level: 1, paid: 1, paidAmount: 400, createdAt: '2026-12-11T09:10:00.000Z', paidAt: '2026-12-11T10:00:00.000Z' });
  addPayout(h, { lead: 2, partner: 100, amount: 400, paidAt: '2026-12-11T10:00:00.000Z' });

  const since = buildExport({ db: h, mode: 'since', now: new Date('2026-12-12T10:00:00Z') });
  const rows = parseCsv(since.csv);

  assert.equal(since.rows, 1);
  assert.equal(cell(rows[1], rows[0], 'заявка'), '2');
  assert.equal(cell(rows[1], rows[0], 'выплачено'), '400');
});

test('выгрузка «с последней»: без markExported курсор не двигается', () => {
  const h = exportFixture();
  const accrual = buildExport({ db: h, mode: 'since', now: new Date('2026-12-03T12:00:00Z') });
  const again = buildExport({ db: h, mode: 'since', now: new Date('2026-12-03T12:01:00Z') });
  assert.equal(accrual.rows, 2, 'без курсора в since попадают оба получателя — 20 % и 5 %');
  assert.equal(again.rows, 2, 'сформированная, но не отправленная выгрузка курсором не становится');

  markExported({ db: h, batchId: accrual.batchId, file: accrual.fileName, now: new Date('2026-12-03T12:02:00Z') });
  const after = buildExport({ db: h, mode: 'since', now: new Date('2026-12-03T12:03:00Z') });
  assert.equal(after.rows, 0, 'после markExported строки уже выгружены');
});

test('выгрузка «с последней»: невыплаченные начисления не попадают', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' });
  addLead(h, { id: 1, partner: 100, createdAt: '2026-12-02T09:00:00.000Z' });
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 2000, eventKey: 'lesson:1:unpaid' });

  const since = buildExport({ db: h, mode: 'since', now: new Date('2026-12-03T12:00:00Z') });
  assert.equal(since.rows, 0, 'без выплаты строка в «с последней» не попадает');
});

test('выгрузка «с последней»: доплата по уже выгруженной заявке не повторяет выгруженную сумму', () => {
  const h = exportFixture();
  const full = buildExport({ db: h, mode: 'full', now: fullExportNow });
  markExported({ db: h, batchId: full.batchId, file: full.fileName, now: fullExportNow });

  // Второй урок той же заявки: 1 000 ₽ → 200 ₽ владельцу и 10 ₽ пригласившему.
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 1000, eventKey: 'lesson:1:second', now: '2026-12-11T09:10:00Z' });
  payoutLead({ db: h.db, leadId: 1, now: '2026-12-11T10:00:00Z' });

  const since = buildExport({ db: h, mode: 'since', now: new Date('2026-12-12T10:00:00Z') });
  const rows = parseCsv(since.csv);
  const owner = rows.find(row => cell(row, rows[0], 'участник') === '100');

  assert.equal(since.rows, 2, 'в инкремент попадают оба получателя второй выплаты');
  assert.equal(
    cell(owner, rows[0], 'выплачено'),
    '200',
    'в инкрементальной выгрузке — только новая выплата 200 ₽, а не 600 ₽ с уже выгруженными 400 ₽',
  );
  assert.equal(
    cell(owner, rows[0], 'начислено20'),
    '200',
    'начисление в инкременте тоже должно быть дельтой 200 ₽, а не кумулятивными 600 ₽',
  );
});

test('выгрузка: колонка «база» содержит стоимость уроков', () => {
  const h = exportFixture();
  accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 500, eventKey: 'lesson:1:base' });

  const result = buildExport({ db: h, mode: 'full', now: fullExportNow });
  const rows = parseCsv(result.csv);
  const owner = rows.find(row => cell(row, rows[0], 'участник') === '100');

  assert.equal(cell(owner, rows[0], 'база'), '2500', 'база = 2 000 ₽ + 500 ₽ проведённых уроков');
});

/* ------------------------------------------------------------------ */
/* 7. Экранирование CSV                                                */
/* ------------------------------------------------------------------ */

test('CSV: точка с запятой и кавычки в имени экранируются', () => {
  const h = exportFixture();
  h.run("UPDATE people SET name = 'Пётр; \"Иванов\"' WHERE id = 100");

  const { csv } = buildExport({ db: h, mode: 'full', now: fullExportNow });
  const rows = parseCsv(csv);
  const owner = rows.find(row => cell(row, rows[0], 'участник') === '100');

  assert.equal(cell(owner, rows[0], 'имя'), 'Пётр; "Иванов"', 'после разбора имя не искажено');
  assert.equal(csv.includes('"Пётр; ""Иванов"""'), true, 'поле взято в кавычки, внутренние удвоены');
  assert.equal(rows.length, 3, 'лишних строк из-за «;» не появилось');
});

test('CSV: формула =1+1 обезврежена апострофом', () => {
  const h = exportFixture();
  h.run("UPDATE leads SET name = '=1+1' WHERE id = 1");

  const { csv } = buildExport({ db: h, mode: 'full', now: fullExportNow });
  const rows = parseCsv(csv);
  const owner = rows.find(row => cell(row, rows[0], 'участник') === '100');

  assert.equal(cell(owner, rows[0], 'ученик'), "'=1+1", 'формула получает префикс апострофа');
});

test('CSV: числовые поля не получают апостроф — 0 остаётся числом', () => {
  const h = freshDb();
  addPerson(h, { id: 100, name: 'Анна' });
  addLead(h, { id: 1, partner: 100, createdAt: '2026-12-02T09:00:00.000Z' });
  addAccrual(h, { lead: 1, partner: 100, amount: 400, paid: 0, paidAmount: 0 });

  const { csv } = buildExport({ db: h, mode: 'full', now: fullExportNow });
  const rows = parseCsv(csv);

  assert.equal(cell(rows[1], rows[0], 'выплачено'), '0', 'ноль — число, а не формула');
  assert.equal(csv.includes(";'0;"), false);
});

test('CSV: перевод строки внутри поля не ломает структуру файла', () => {
  const h = exportFixture();
  h.run("UPDATE people SET name = 'Первая\nВторая' WHERE id = 100");

  const { csv } = buildExport({ db: h, mode: 'full', now: fullExportNow });
  const rows = parseCsv(csv);
  const owner = rows.find(row => cell(row, rows[0], 'участник') === '100');

  assert.equal(rows.length, 3, 'перенос внутри кавычек не создаёт новую строку CSV');
  assert.equal(cell(owner, rows[0], 'имя'), 'Первая\nВторая');
});

/* ------------------------------------------------------------------ */
/* 8. Миграции: старая база с finance.lead PRIMARY KEY                 */
/* ------------------------------------------------------------------ */

const LEGACY_DDL = `
CREATE TABLE people(id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, ref INTEGER REFERENCES people, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE leads(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people NOT NULL, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, username TEXT, comment TEXT NOT NULL, status TEXT DEFAULT 'новая');
CREATE TABLE events(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, action TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE finance(lead INTEGER PRIMARY KEY REFERENCES leads, amount INTEGER NOT NULL CHECK(amount>0), paid INTEGER DEFAULT 0);
CREATE TABLE questions(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, body TEXT, answer TEXT);
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE states(scope TEXT, tg INTEGER, value TEXT, PRIMARY KEY(scope,tg));
`;

function makeLegacyDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-black-'));
  const file = path.join(dir, 'legacy.sqlite');
  const db = new DatabaseSync(file);
  db.exec(LEGACY_DDL);
  db.exec("INSERT INTO people(id, tg, name, ref) VALUES(100, 1000, 'Анна', NULL)");
  db.exec("INSERT INTO people(id, tg, name, ref) VALUES(101, 1001, 'Борис', 100)");
  db.exec("INSERT INTO leads(id, partner, tg, name, comment, status) VALUES(1, 100, 2001, 'Иван', 'x', 'оплачена')");
  db.exec("INSERT INTO leads(id, partner, tg, name, comment, status) VALUES(2, 100, 2002, 'Мария', 'y', 'оплачена')");
  db.exec("INSERT INTO leads(id, partner, tg, name, comment, status) VALUES(3, 101, 2003, 'Пётр', 'z', 'новая')");
  db.exec('INSERT INTO finance(lead, amount, paid) VALUES(1, 400, 0)');
  db.exec('INSERT INTO finance(lead, amount, paid) VALUES(2, 600, 1)');
  db.exec('INSERT INTO finance(lead, amount, paid) VALUES(3, 200, 1)');
  db.exec('PRAGMA user_version = 0');
  const before = {
    people: Number(db.prepare('SELECT count(*) AS n FROM people').get().n),
    leads: Number(db.prepare('SELECT count(*) AS n FROM leads').get().n),
    financeRows: Number(db.prepare('SELECT count(*) AS n FROM finance').get().n),
    financeSum: Number(db.prepare('SELECT sum(amount) AS n FROM finance').get().n),
  };
  db.close();
  return { dir, file, before };
}

test('миграция: старая база с finance.lead PRIMARY KEY переезжает без потери строк', () => {
  const legacy = makeLegacyDb();
  const h = openDb(legacy.file);
  const result = migrate(h);

  assert.equal(result.to >= 1, true, 'user_version поднят');
  const info = h.all('PRAGMA table_info(finance)');
  const lead = info.find(column => column.name === 'lead');
  assert.equal(Number(lead.pk), 0, 'lead больше не PRIMARY KEY — можно писать две строки на заявку');
  assert.equal(info.some(column => column.name === 'id'), true, 'появился суррогатный id');

  const after = h.get('SELECT count(*) AS n, sum(amount) AS s FROM finance');
  assert.equal(Number(after.n), legacy.before.financeRows, 'количество строк сохранено');
  assert.equal(Number(after.s), legacy.before.financeSum, 'сумма начислений сохранена');
  assert.equal(h.get('SELECT count(*) AS n FROM people').n, legacy.before.people);
  assert.equal(h.get('SELECT count(*) AS n FROM leads').n, legacy.before.leads);

  const rows = h.all('SELECT lead, partner, amount, level, paid, paid_amount, operation_key FROM finance ORDER BY lead');
  assert.deepEqual(rows.map(row => Number(row.amount)), [400, 600, 200]);
  assert.deepEqual(rows.map(row => Number(row.partner)), [100, 100, 101], 'partner подставлен из leads');
  assert.deepEqual(rows.map(row => Number(row.level)), [1, 1, 1]);
  assert.deepEqual(rows.map(row => Number(row.paid_amount)), [0, 600, 200], 'paid_amount догнан для старых выплат');
  assert.equal(
    rows.every(row => row.operation_key === null || String(row.operation_key).length > 0),
    true,
    'у легаси-строк operation_key либо пуст (NULL допускает частичный уникальный индекс), либо заполнен',
  );
  assert.equal(h.get('PRAGMA integrity_check').integrity_check, 'ok');

  h.close();
  fs.rmSync(legacy.dir, { recursive: true, force: true });
});

test('миграция: повторный запуск ничего не делает и не теряет данные', () => {
  const legacy = makeLegacyDb();
  const h = openDb(legacy.file);
  const first = migrate(h);
  const snapshot = h.all('SELECT lead, partner, amount, level, paid_amount, operation_key FROM finance ORDER BY lead');

  const second = migrate(h);
  assert.equal(second.count, 0, 'повторная миграция — no-op');
  assert.equal(second.from, first.to);
  assert.equal(second.to, first.to);

  const again = h.all('SELECT lead, partner, amount, level, paid_amount, operation_key FROM finance ORDER BY lead');
  assert.deepEqual(again, snapshot, 'данные не изменились');
  assert.equal(h.get('SELECT count(*) AS n FROM finance').n, legacy.before.financeRows);

  h.close();
  fs.rmSync(legacy.dir, { recursive: true, force: true });
});

test('миграция: пустая база получает таблицы выплат, выгрузок и логов', () => {
  const h = freshDb();
  const tables = h.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(row => row.name);

  for (const table of ['people', 'leads', 'finance', 'payouts', 'exports', 'logs']) {
    assert.equal(tables.includes(table), true, `нет таблицы ${table}`);
  }
  assert.equal(h.get('PRAGMA user_version').user_version >= 1, true);
});

/* ------------------------------------------------------------------ */
/* 9. Крайние случаи                                                   */
/* ------------------------------------------------------------------ */

test('крайний случай: стоимость урока 0 ₽ — начислений нет, исключения нет', () => {
  const h = twoLevels();
  const result = accrueLesson({ db: h.db, leadId: 1, lessonCostRub: 0, eventKey: 'lesson:1:zero' });

  assert.equal(result.ok, true);
  assert.equal(result.level1.amount, 0);
  assert.equal(result.level2, null);
  assert.equal(result.total, 0);
  assert.equal(h.get('SELECT count(*) AS n FROM finance').n, 0, 'нулевые начисления не пишутся');
});

test('крайний случай: отрицательная стоимость урока — понятная ошибка', () => {
  const h = twoLevels();
  assert.throws(
    () => accrueLesson({ db: h.db, leadId: 1, lessonCostRub: -100, eventKey: 'lesson:1:negative' }),
    /неотрицательн/i,
  );
  assert.equal(h.get('SELECT count(*) AS n FROM finance').n, 0);
});

test('крайний случай: несуществующая заявка — ok:false и ноль строк', () => {
  const h = twoLevels();
  const result = accrueLesson({ db: h.db, leadId: 999, lessonCostRub: 2000, eventKey: 'lesson:999:a' });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'заявка не найдена');
  assert.equal(h.get('SELECT count(*) AS n FROM finance').n, 0);
});

test('документирующий: finance не проверяет статус заявки — гейт остаётся в bot.mjs', () => {
  const h = twoLevels();
  addLead(h, { id: 2, partner: 100, name: 'Неоплаченный', status: 'новая', tg: 800002 });

  const result = accrueLesson({ db: h.db, leadId: 2, lessonCostRub: 2000, eventKey: 'lesson:2:new' });

  assert.equal(result.ok, true, 'модуль начисляет по любой заявке');
  assert.equal(h.get('SELECT count(*) AS n FROM finance WHERE lead = 2').n, 2, 'статус проверяется только командой /credit в bot.mjs');
});
