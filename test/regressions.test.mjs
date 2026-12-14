/**
 * test/regressions.test.mjs — регрессионные тесты на 4 критичных бага,
 * исправленных в коммите 6a8e5de («fix(критичные баги QA)»).
 *
 * Что фиксируем (по одному блоку на баг):
 *   1. ученик с существующей заявкой нажимает «Зарегистрироваться» —
 *      регистрация ДОЛЖНА продолжаться, а не возвращать статус заявки;
 *   2. после нажатия любой кнопки текстовое состояние сбрасывается:
 *      «Изменить карту» → «Финансы» → текст НЕ должен сохраняться как карта;
 *   3. /credit на ту же метку урока не задваивает начисление (идемпотентность);
 *   4. пагинация админской структуры: cb 'structure:1' открывает ВТОРУЮ
 *      страницу, а не справку «Управление программой».
 *
 * Тесты поведенческие: дёргают те же обработчики partner()/admin(), что и
 * Telegram-апдейты (через харнесс test/menu-helpers.mjs), и проверяют то,
 * что увидит человек в чате. Прямой SQL — только для фикстур и для сверки
 * состояния базы (карта, строки finance, текстовое состояние).
 *
 * Запуск: node --test test/regressions.test.mjs
 * Зависимости: только node:* (харнесс — test/menu-helpers.mjs).
 *
 * Важно: у каждого теста своя in-memory сессия (openMenuSession), поэтому
 * тесты не зависят от порядка запуска и не портят живую data.sqlite.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openMenuSession } from './menu-helpers.mjs';

/* ------------------------------------------------------------------ */
/* Мини-харнесс                                                        */
/* ------------------------------------------------------------------ */

/** Своя сессия на тест: bot.mjs с мок-Telegram и пустой базой в памяти. */
async function withBot(fn) {
  const bot = await openMenuSession();
  try {
    return await fn(bot);
  } finally {
    await bot.close();
  }
}

const OWNER = { id: 777, first_name: 'Владелец' };
const OWNER_KEY = 'owner';

/** Назначить владельца (иначе админ-бот отвечает «Доступ только владельцу»). */
function makeOwner(bot) {
  bot.run(
    'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    OWNER_KEY, String(OWNER.id),
  );
  return OWNER;
}

const PARTNER_PHONE = '+7 999 111-22-33';
const PARTNER_PHONE_CLEAN = '+79991112233';
const PARTNER_CARD = '4276 1234 5678 9012';
const PARTNER_CARD_CLEAN = '4276123456789012';

/** Сид участника напрямую (фикстура, не проверка логики). */
function seedPerson(bot, { id, tg, name = 'Партнёр', ref = null }) {
  bot.run('INSERT INTO people(id,tg,name,ref) VALUES(?,?,?,?)', id, tg, name, ref);
}

/** Сид заявки ученика напрямую (фикстура). */
function seedLead(bot, { id, partner, tg, name = 'Ученик', comment = '8 класс, математика', status = 'оплачена' }) {
  bot.run(
    'INSERT INTO leads(id,partner,tg,name,comment,status) VALUES(?,?,?,?,?,?)',
    id, partner, tg, name, comment, status,
  );
}

/** Пройти регистрацию участника через кнопку «Зарегистрироваться» до конца. */
async function registerViaJoin(s, { phone = PARTNER_PHONE, card = PARTNER_CARD, bank = 'Сбербанк' } = {}) {
  await s.say('/start');
  await s.press('join');
  await s.say(phone);
  await s.say(card);
  await s.say(bank);
  return s.press('ref:none');
}

const cardOf = (bot, tg) => bot.get('SELECT payout_card FROM people WHERE tg=?', tg)?.payout_card;
const stateOf = (bot, tg) => bot.get('SELECT value FROM states WHERE scope=? AND tg=?', 'partner', tg)?.value;
const financeOf = (bot, leadId) => bot.all('SELECT * FROM finance WHERE lead=? ORDER BY id', leadId);

/* ================================================================== */
/* БАГ 1. Ученик с существующей заявкой и кнопка «Зарегистрироваться»  */
/* ================================================================== */

test('1а · ученик с заявкой: «Зарегистрироваться» просит телефон, а не показывает статус', async () => {
  await withBot(async (bot) => {
    seedPerson(bot, { id: 100, tg: 1000, name: 'Партнёр' });
    seedLead(bot, { id: 7, partner: 100, tg: 5005, name: 'Ученик', status: 'оплачена' });

    const s = bot.as({ id: 5005, first_name: 'Ученик' });
    await s.say('/start');

    const page = await s.press('join');
    assert.match(page.text, /Пришли свой телефон/, 'кнопка «Зарегистрироваться» должна начинать регистрацию');
    assert.doesNotMatch(page.text, /Ваша заявка №/, 'статус заявки не должен перебивать старт регистрации');
    assert.ok(page.cbs.includes('cancel'), 'в форме регистрации есть «Отмена»');
  });
});

test('1б · ученик с заявкой: текст после кнопки продолжает регистрацию (ловушка на статусе)', async () => {
  await withBot(async (bot) => {
    seedPerson(bot, { id: 100, tg: 1000, name: 'Партнёр' });
    seedLead(bot, { id: 7, partner: 100, tg: 5005, name: 'Ученик', status: 'оплачена' });

    const s = bot.as({ id: 5005, first_name: 'Ученик' });
    await s.say('/start');
    await s.press('join');

    // Именно тут до фикса бот отвечал статусом заявки вместо продолжения регистрации.
    const phone = await s.say(PARTNER_PHONE);
    assert.match(phone.text, /Телефон сохранён/, 'телефон должен приниматься как шаг регистрации');
    assert.doesNotMatch(phone.text, /Ваша заявка №/, 'текст во время регистрации не должен уводить в статус заявки');
  });
});

test('1в · ученик с заявкой: регистрация доходит до конца и сохраняет реквизиты', async () => {
  await withBot(async (bot) => {
    seedPerson(bot, { id: 100, tg: 1000, name: 'Партнёр' });
    seedLead(bot, { id: 7, partner: 100, tg: 5005, name: 'Ученик', status: 'оплачена' });

    const s = bot.as({ id: 5005, first_name: 'Ученик' });
    const done = await registerViaJoin(s);

    const person = bot.get('SELECT * FROM people WHERE tg=?', 5005);
    assert.ok(person, 'ученик должен стать участником — регистрация не должна обрываться');
    assert.equal(person.phone, PARTNER_PHONE_CLEAN);
    assert.equal(person.payout_card, PARTNER_CARD_CLEAN);
    assert.equal(person.payout_bank, 'Сбербанк');
    assert.equal(person.ref, null, 'пришёл сам — пригласившего нет');

    // Заявка ученика не потерялась и не переписалась.
    const lead = bot.get('SELECT * FROM leads WHERE id=?', 7);
    assert.equal(lead.status, 'оплачена');
    assert.equal(lead.partner, 100);

    // В конце — главное меню участника (6 хабов), а не тупик.
    assert.equal(done.buttons.length, 6, 'после регистрации показывается меню из 6 хабов');
  });
});

test('1г · ученик с заявкой: текст без кнопки по-прежнему показывает статус заявки', async () => {
  await withBot(async (bot) => {
    seedPerson(bot, { id: 100, tg: 1000, name: 'Партнёр' });
    seedLead(bot, { id: 7, partner: 100, tg: 5005, name: 'Ученик', status: 'в работе' });

    const s = bot.as({ id: 5005, first_name: 'Ученик' });
    await s.say('/start');

    const page = await s.say('спасибо');
    assert.match(page.text, /Ваша заявка №7/, 'фикс не должен снести экран статуса для простого текста');
    assert.match(page.text, /в работе/, 'статус заявки виден ученику');
  });
});

/* ================================================================== */
/* БАГ 2. Сброс текстового состояния при нажатии кнопки                */
/* ================================================================== */

test('2а · «Изменить карту» → «💰 Финансы» → текст НЕ сохраняется как карта', async () => {
  await withBot(async (bot) => {
    const actor = { id: 7101, first_name: 'Карта' };
    const s = bot.as(actor);
    await registerViaJoin(s);

    const prompt = await s.press('prof:card');
    assert.match(prompt.text, /Пришли новое значение/, 'кнопка «Изменить карту» просит новое значение');

    const hub = await s.press('hub_money');
    assert.match(hub.text, /Финансы/, 'хаб «Финансы» открылся');

    const leak = await s.say('9999000011112222');

    assert.equal(
      cardOf(bot, actor.id), PARTNER_CARD_CLEAN,
      'текст, отправленный после «Финансов», не должен сохраняться как карта',
    );
    assert.notEqual(leak.text, 'Сохранено.', 'бот не должен отвечать «Сохранено.» на этот текст');
    assert.equal(
      stateOf(bot, actor.id), undefined,
      'нажатие кнопки должно сбросить текстовое состояние «prof:card»',
    );
  });
});

test('2б · «Изменить карту» → дочерняя кнопка «Сводка и начисления» (money) сбрасывает состояние', async () => {
  await withBot(async (bot) => {
    const actor = { id: 7102, first_name: 'Карта2' };
    const s = bot.as(actor);
    await registerViaJoin(s);

    await s.press('prof:card');
    const nav = await s.press('money');
    assert.match(nav.text, /Начислено всего/, 'открылась сводка по финансам');

    const leak = await s.say('9999000011112222');
    assert.equal(cardOf(bot, actor.id), PARTNER_CARD_CLEAN, 'карта не изменилась');
    assert.notEqual(leak.text, 'Сохранено.');
    assert.equal(stateOf(bot, actor.id), undefined);
  });
});

test('2в · «Изменить карту» → любой раздел из списка сбрасывает текстовое состояние', async () => {
  await withBot(async (bot) => {
    const actor = { id: 7103, first_name: 'Карта3' };
    const s = bot.as(actor);
    await registerViaJoin(s);

    const buttons = ['money', 'profile', 'students', 'terms', 'guides', 'payouts_history', 'faq', 'menu'];
    const leaked = [];

    for (const cb of buttons) {
      await s.press('prof:card');
      await s.press(cb);
      const left = stateOf(bot, actor.id);
      if (left !== undefined) leaked.push(`${cb} → state=${left}`);
    }

    assert.deepEqual(leaked, [], `эти кнопки не сбросили текстовое состояние:\n${leaked.join('\n')}`);
  });
});

test('2г · все 6 хабов главного меню сбрасывают текстовое состояние', async () => {
  await withBot(async (bot) => {
    const actor = { id: 7104, first_name: 'Карта4' };
    const s = bot.as(actor);
    await registerViaJoin(s);

    const hubs = ['hub_money', 'hub_people', 'hub_invite', 'hub_learn', 'hub_profile', 'hub_help'];
    const leaked = [];

    for (const cb of hubs) {
      await s.press('prof:card');
      const hub = await s.press(cb);
      assert.equal(hub.sends, 1, `${cb} должен ответить одним сообщением`);
      const left = stateOf(bot, actor.id);
      if (left !== undefined) leaked.push(`${cb} → state=${left}`);
    }

    assert.deepEqual(leaked, [], `главное меню — это навигация, состояние ввода должно сбрасываться:\n${leaked.join('\n')}`);
  });
});

test('2д · корректный ввод после «Изменить карту» всё ещё сохраняется (сброс не сломал сам ввод)', async () => {
  await withBot(async (bot) => {
    const actor = { id: 7105, first_name: 'Карта5' };
    const s = bot.as(actor);
    await registerViaJoin(s);

    await s.press('prof:card');
    const saved = await s.say('2202 2000 0000 1234');
    assert.equal(saved.text, 'Сохранено.');
    assert.equal(cardOf(bot, actor.id), '2202200000001234', 'новый номер карты записан');
    assert.equal(stateOf(bot, actor.id), undefined, 'после сохранения состояние пустое');
  });
});

/* ================================================================== */
/* БАГ 3. /credit: идемпотентность по метке урока                      */
/* ================================================================== */

/** Владелец + участник №100 + оплаченная заявка №7 (ученик №5005). */
function seedPaidLead(bot) {
  makeOwner(bot);
  seedPerson(bot, { id: 100, tg: 1000, name: 'Партнёр' });
  seedLead(bot, { id: 7, partner: 100, tg: 5005, name: 'Ученик', status: 'оплачена' });
}

test('3а · /credit начисляет 20% за оплаченный урок и пишет ключ «lesson:<заявка>:<метка>»', async () => {
  await withBot(async (bot) => {
    seedPaidLead(bot);

    const page = await bot.admin(OWNER, '/credit 7 2000 u12');
    assert.match(page.text, /Начислено 400 ₽/, '20% от 2 000 ₽ = 400 ₽');

    const rows = financeOf(bot, 7);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].amount, 400);
    assert.equal(rows[0].level, 1);
    assert.equal(rows[0].operation_key, 'lesson:7:u12', 'ключ идемпотентности содержит метку урока');
  });
});

test('3б · /credit с той же меткой не задваивает начисление', async () => {
  await withBot(async (bot) => {
    seedPaidLead(bot);

    await bot.admin(OWNER, '/credit 7 2000 u12');
    const repeat = await bot.admin(OWNER, '/credit 7 2000 u12');

    assert.match(repeat.text, /уже учтён/, 'повтор отвечает «Этот урок уже учтён»');
    assert.match(repeat.text, /u12/, 'в ответе названа метка урока');

    const rows = financeOf(bot, 7);
    assert.equal(rows.length, 1, 'вторая строка начисления не появилась');
    assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), 400, 'сумма не удвоилась');
  });
});

test('3в · /credit с той же меткой, но другой суммой не начисляет', async () => {
  await withBot(async (bot) => {
    seedPaidLead(bot);

    await bot.admin(OWNER, '/credit 7 2000 u12');
    const repeat = await bot.admin(OWNER, '/credit 7 3000 u12');

    assert.match(repeat.text, /уже учтён/, 'метка важнее суммы — опечатка в сумме не создаёт второе начисление');
    const rows = financeOf(bot, 7);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].amount, 400);
  });
});

test('3г · /credit с другой меткой начисляет за новый урок', async () => {
  await withBot(async (bot) => {
    seedPaidLead(bot);

    await bot.admin(OWNER, '/credit 7 2000 u12');
    const second = await bot.admin(OWNER, '/credit 7 2000 u13');

    assert.match(second.text, /Начислено 400 ₽/, 'новая метка — новый урок');
    const rows = financeOf(bot, 7);
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map(row => row.operation_key),
      ['lesson:7:u12', 'lesson:7:u13'],
      'у каждого урока свой ключ',
    );
  });
});

test('3д · /credit по неоплаченной заявке отклоняется', async () => {
  await withBot(async (bot) => {
    makeOwner(bot);
    seedPerson(bot, { id: 100, tg: 1000, name: 'Партнёр' });
    seedLead(bot, { id: 8, partner: 100, tg: 5006, name: 'Второй', status: 'новая' });

    const page = await bot.admin(OWNER, '/credit 8 2000 z1');
    assert.match(page.text, /Сначала отметь оплату/, 'без статуса «оплачена» начисления нет');
    assert.equal(financeOf(bot, 8).length, 0);
  });
});

test('3е · документирующий: /credit без метки каждый раз новая авто-метка, повтор начисляет', async () => {
  await withBot(async (bot) => {
    seedPaidLead(bot);

    const first = await bot.admin(OWNER, '/credit 7 2000');
    const second = await bot.admin(OWNER, '/credit 7 2000');

    assert.match(first.text, /Метка урока: auto-/, 'без метки бот подставляет авто-метку');
    assert.match(first.text, /Для защиты от случайного повтора указывай свою/, 'бот сам предупреждает о риске повтора');
    assert.match(second.text, /Начислено 400 ₽/, 'авто-метка новая, поэтому второй вызов снова начисляет');

    const rows = financeOf(bot, 7);
    assert.equal(rows.length, 2, 'зафиксированный риск: без метки двойное нажатие = два начисления');
    assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), 800);
  });
});

/* ================================================================== */
/* БАГ 4. Пагинация админской структуры                                */
/* ================================================================== */

test('4а · structure:1 открывает вторую страницу структуры, а не справку', async () => {
  await withBot(async (bot) => {
    makeOwner(bot);
    for (let i = 0; i < 20; i += 1) {
      seedPerson(bot, { id: 200 + i, tg: 10000 + i, name: 'Участник ' + (200 + i) });
    }

    const first = await bot.adminPress(OWNER, 'structure');
    assert.match(first.text, /Структура программы/, 'первая страница структуры открывается');
    assert.match(first.text, /· 1\/2/, 'на первой странице счётчик 1/2');
    assert.ok(first.cbs.includes('structure:1'), 'на первой странице есть кнопка «Дальше →» на structure:1');
    assert.ok(first.text.includes('Участник 200'), 'первая страница начинается с младших номеров');

    const second = await bot.adminPress(OWNER, 'structure:1');
    assert.doesNotMatch(second.text, /Управление программой/, 'cb structure:1 не должен падать в справку');
    assert.match(second.text, /Структура программы/, 'ответ — экран структуры');
    assert.match(second.text, /· 2\/2/, 'cb structure:1 должен открывать ВТОРУЮ страницу');
    assert.ok(second.text.includes('Участник 215'), 'вторая страница содержит вторую порцию участников');
    assert.ok(!second.text.includes('Участник 200'), 'первая порция на второй странице не повторяется');
    assert.notEqual(second.text, first.text, 'страницы не должны быть одинаковыми');
  });
});

test('4б · structure:<вне диапазона> не роняет бота и не показывает справку', async () => {
  await withBot(async (bot) => {
    makeOwner(bot);
    seedPerson(bot, { id: 200, tg: 10000, name: 'Участник 200' });

    const page = await bot.adminPress(OWNER, 'structure:99');
    assert.doesNotMatch(page.text, /Управление программой/, 'вне диапазона — всё ещё экран структуры');
    assert.match(page.text, /Структура программы/, 'ответ — экран структуры');
    assert.ok(page.sends >= 1, 'бот ответил, а не упал');
  });
});
