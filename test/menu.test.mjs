/**
 * test/menu.test.mjs — приёмочные тесты ЦЕЛЕВОЙ структуры меню участника:
 * 12 кнопок → 6 разделов-хабов.
 *
 * Тесты написаны по контракту из постановки, а не по текущей реализации:
 *   - главное меню содержит ровно 6 кнопок hub_* в заданном порядке;
 *   - каждый хаб содержит ровно своих детей;
 *   - из каждого хаба есть «← Назад» с cb='menu';
 *   - все старые callback-и продолжают работать при прямом вызове;
 *   - в главном меню нет прямых старых кнопок и админских разделов.
 *
 * Запуск: node --test test/menu.test.mjs
 * Зависимости: только node:* (харнесс — test/menu-helpers.mjs).
 *
 * ЧАСТЬ ТЕСТОВ СЕЙЧАС КРАСНАЯ — это ожидаемо: они фиксируют целевое
 * состояние до перестройки. Разбор «красный/зелёный» — в docs/MENU-TESTS.md.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { openMenuSession } from './menu-helpers.mjs';

/* ------------------------------------------------------------------ */
/* Контракт целевой структуры меню                                     */
/* ------------------------------------------------------------------ */

const HUBS = [
  { cb: 'hub_money', label: '💰 Финансы', children: ['money', 'payouts_history'] },
  { cb: 'hub_people', label: '👥 Ученики и команда', children: ['students', 'refs', 'structure_my'] },
  { cb: 'hub_invite', label: '🔗 Пригласить', children: ['mylink', 'myref', 'invitations', 'cards'] },
  { cb: 'hub_learn', label: '📚 Обучение и материалы', children: ['guides', 'objections', 'week1', 'scripts_lib', 'courses', 'parents', 'teachers'] },
  { cb: 'hub_profile', label: '👤 Профиль', children: ['profile'] },
  { cb: 'hub_help', label: '❓ Помощь и условия', children: ['questions', 'terms', 'faq'] },
];

const HUB_CBS = HUBS.map(hub => hub.cb);
const HUB_LABELS = HUBS.map(hub => hub.label);

/** Старые callback-и, которые обязаны работать при прямом вызове. */
const LEGACY_CBS = [
  'money', 'guides', 'invitations', 'courses', 'parents', 'teachers', 'questions',
  'terms', 'profile', 'mylink', 'myref', 'students', 'refs', 'payouts_history', 'objections',
];

/** Callback-и админских разделов: участнику они недоступны. */
const ADMIN_CBS = ['structure', 'accruals', 'perpartner', 'payments', 'export', 'list', 'leads', 'openq'];

/* ------------------------------------------------------------------ */
/* Харнесс                                                             */
/* ------------------------------------------------------------------ */

let bot;
before(async () => {
  bot = await openMenuSession();
});
after(async () => {
  await bot?.close();
});

/** cb кнопок страницы без служебной «Назад/Главное меню». */
function childCbs(page) {
  return page.buttons
    .map(item => item.callback_data)
    .filter(cb => cb !== undefined && cb !== 'menu');
}

/** Сравнить наборы callback-ов без учёта порядка и повторов. */
function assertSameSet(actual, expected, message) {
  assert.deepEqual(
    [...new Set(actual)].sort(),
    [...new Set(expected)].sort(),
    message,
  );
}

/** Страница откатилась в главное меню (значит обработчика cb нет). */
function isMainMenu(page) {
  return page.cbs.length === HUB_CBS.length && page.cbs.every((cb, i) => cb === HUB_CBS[i]);
}

/* ------------------------------------------------------------------ */
/* 1. Главное меню                                                     */
/* ------------------------------------------------------------------ */

test('главное меню: ровно 6 кнопок-хабов в заданном порядке', async () => {
  const page = await bot.press('menu');

  assert.equal(page.sends, 1, 'главное меню отправляется одним сообщением');
  assert.equal(page.buttons.length, 6, `ожидалось 6 кнопок, получено ${page.buttons.length}: ${page.cbs.join(', ')}`);
  assert.deepEqual(page.cbs, HUB_CBS, 'порядок хабов должен совпадать с контрактом');
});

test('главное меню: подписи кнопок совпадают с контрактом', async () => {
  const page = await bot.press('menu');
  assert.deepEqual(page.buttons.map(item => item.text), HUB_LABELS);
});

test('главное меню после /start у зарегистрированного участника — те же 6 хабов', async () => {
  const page = await bot.say('/start');
  assert.deepEqual(page.cbs, HUB_CBS, '/start должен показывать главное меню из 6 хабов');
});

/* ------------------------------------------------------------------ */
/* 2. Каждый хаб содержит своих детей                                  */
/* ------------------------------------------------------------------ */

for (const hub of HUBS) {
  test(`${hub.cb}: открывается и содержит своих детей`, async () => {
    const page = await bot.press(hub.cb);

    assert.equal(page.sends, 1, `${hub.cb} должен ответить одним сообщением`);
    assert.ok(page.text.trim().length > 0, `${hub.cb} вернул пустой текст`);
    assertSameSet(
      childCbs(page),
      hub.children,
      `${hub.cb}: состав дочерних кнопок не совпадает с контрактом (получено: ${childCbs(page).join(', ') || '—'})`,
    );
  });
}

/* ------------------------------------------------------------------ */
/* 3. Сквозное правило «← Назад» → главное меню                        */
/* ------------------------------------------------------------------ */

test('из каждого хаба кнопка с cb=menu возвращает в главное меню', async () => {
  for (const hub of HUBS) {
    const page = await bot.press(hub.cb);
    const back = page.buttons.find(item => item.callback_data === 'menu');
    assert.ok(back, `${hub.cb}: нет кнопки с callback_data='menu'`);

    const menu = await bot.press('menu');
    assert.deepEqual(menu.cbs, HUB_CBS, `${hub.cb}: после нажатия «Назад» показано не главное меню`);
  }
});

test('из каждого хаба кнопка возврата подписана «← Назад»', async () => {
  for (const hub of HUBS) {
    const page = await bot.press(hub.cb);
    const back = page.buttons.find(item => item.callback_data === 'menu');
    assert.ok(back, `${hub.cb}: нет кнопки с callback_data='menu'`);
    assert.match(back.text, /←\s*Назад/i, `${hub.cb}: кнопка возврата называется «${back.text}», а по контракту — «← Назад»`);
  }
});

/* ------------------------------------------------------------------ */
/* 4. Старые callback-и живы                                           */
/* ------------------------------------------------------------------ */

test('старые cb живы: прямой вызов даёт непустой ответ без ошибки', async () => {
  const problems = [];

  for (const cb of LEGACY_CBS) {
    try {
      const page = await bot.press(cb);
      if (page.sends === 0) problems.push(`${cb}: ничего не отправлено`);
      else if (!page.text.trim()) problems.push(`${cb}: пустой текст ответа`);
      else if (isMainMenu(page)) problems.push(`${cb}: откатился в главное меню — обработчик потерян`);
    } catch (error) {
      problems.push(`${cb}: исключение «${error.message}»`);
    }
  }

  assert.deepEqual(problems, [], `старые callback-и должны работать:\n${problems.join('\n')}`);
});

test('каждый старый cb доступен хотя бы из одного хаба — старые функции не осиротели', async () => {
  const reachable = new Set();
  for (const hub of HUBS) {
    const page = await bot.press(hub.cb);
    for (const cb of childCbs(page)) reachable.add(cb);
  }

  const orphaned = LEGACY_CBS.filter(cb => !reachable.has(cb));
  assert.deepEqual(orphaned, [], `эти старые cb больше не доступны ни из одного хаба: ${orphaned.join(', ')}`);
});

/* ------------------------------------------------------------------ */
/* 5. В главном меню нет прямых старых кнопок                          */
/* ------------------------------------------------------------------ */

test('в главном меню нет прямых кнопок money/guides/profile и прочих старых', async () => {
  const page = await bot.press('menu');
  const leaked = page.buttons
    .map(item => item.callback_data)
    .filter(cb => LEGACY_CBS.includes(cb));

  assert.deepEqual(leaked, [], `старые кнопки должны жить только внутри хабов, а в меню есть: ${leaked.join(', ')}`);
});

test('ни один cb из главного меню не ведёт в админские разделы', async () => {
  const page = await bot.press('menu');
  const leaked = page.buttons
    .map(item => item.callback_data)
    .filter(cb => ADMIN_CBS.includes(cb) || /^(exp:|p:)/.test(cb || ''));

  assert.deepEqual(leaked, [], `в меню участника не должно быть админских разделов: ${leaked.join(', ')}`);
});

test('в хабах нет админских кнопок', async () => {
  const problems = [];
  for (const hub of HUBS) {
    const page = await bot.press(hub.cb);
    for (const button of page.buttons) {
      const cb = button.callback_data || '';
      if (ADMIN_CBS.includes(cb) || /^(exp:|p:)/.test(cb)) problems.push(`${hub.cb} → ${cb}`);
    }
  }
  assert.deepEqual(problems, [], `админские разделы просочились в хабы: ${problems.join(', ')}`);
});

/* ------------------------------------------------------------------ */
/* 6. Дети хаба действительно работают, а не откатываются в меню       */
/* ------------------------------------------------------------------ */

test('каждый дочерний cb из хаба отвечает своей страницей, а не откатом в меню', async () => {
  const problems = [];

  for (const hub of HUBS) {
    for (const cb of hub.children) {
      try {
        const page = await bot.press(cb);
        if (page.sends === 0) problems.push(`${cb}: ничего не отправлено`);
        else if (!page.text.trim()) problems.push(`${cb}: пустой текст`);
        else if (isMainMenu(page)) problems.push(`${cb}: откат в главное меню — обработчика нет`);
      } catch (error) {
        problems.push(`${cb}: исключение «${error.message}»`);
      }
    }
  }

  assert.deepEqual(problems, [], `дочерние кнопки хабов должны работать:\n${problems.join('\n')}`);
});
