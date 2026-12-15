import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openMenuSession } from './menu-helpers.mjs';

/**
 * Форма inline-клавиатуры — то, что Telegram проверяет первым.
 * Реальный Bot API отвечает 400 «expected an Array of InlineKeyboardButton»,
 * если строка клавиатуры — объект вместо массива. Мок такое глотает,
 * поэтому проверяем структуру сами, до отправки.
 */

let session;
before(async () => {
  session = await openMenuSession();
  session.seedPerson({ id: 100, tg: 11, name: 'Тест' });
  await session.press('menu');
});
after(async () => { await session?.close(); });

const CASES = [
  'menu', 'hub_money', 'hub_people', 'hub_invite', 'hub_learn', 'hub_profile', 'hub_help',
  'mylink', 'myref', 'invitations', 'cards', 'card:parent', 'card:student',
  'scripts_lib', 'script:0', 'guides', 'gp:1', 'g:0', 'g:6',
  'objections', 'obj:0', 'obj:7', 'week1', 'faq', 'faq:0', 'faq:9',
  'money', 'payouts_history', 'students', 'refs', 'structure_my', 'profile',
  'questions', 'terms', 'courses', 'parents', 'teachers', 'teacher:0',
  'invite:0', 'invite:3', 'invite:7',
];

function checkKeyboard(markup, cb) {
  assert.ok(markup === null || Array.isArray(markup), `${cb}: reply_markup должен быть массивом`);
  if (markup === null) return 0;
  markup.forEach((row, ri) => {
    assert.ok(Array.isArray(row), `${cb}: строка ${ri} должна быть массивом, а не ${typeof row}`);
    assert.ok(row.length > 0, `${cb}: строка ${ri} пустая`);
    row.forEach((btn, bi) => {
      assert.ok(btn && typeof btn === 'object' && !Array.isArray(btn),
        `${cb}: кнопка ${ri}.${bi} должна быть объектом`);
      assert.ok(typeof btn.text === 'string' && btn.text.length > 0,
        `${cb}: кнопка ${ri}.${bi} без текста`);
      const actions = ['callback_data', 'url', 'copy_text', 'web_app', 'login_url'].filter(k => btn[k] !== undefined);
      assert.ok(actions.length === 1, `${cb}: кнопка ${ri}.${bi} «${btn.text}» должна иметь ровно одно действие, а имеет ${actions.join(',') || 'ничего'}`);
      if (btn.callback_data !== undefined) {
        assert.ok(typeof btn.callback_data === 'string' && btn.callback_data.length <= 64,
          `${cb}: callback_data кнопки ${ri}.${bi} должен быть строкой ≤64 байт`);
      }
    });
  });
  return markup.length;
}

test('каждая клавиатура — массив массивов кнопок', async () => {
  const problems = [];
  for (const cb of CASES) {
    try {
      const reply = await session.press(cb);
      assert.ok(reply, `${cb}: бот ничего не отправил`);
      if (reply.method === 'sendDocument') continue;
      checkKeyboard(reply.markup, cb);
    } catch (error) {
      problems.push(`${cb}: ${error.message}`);
    }
  }
  assert.deepEqual(problems, [], 'клавиатуры с неверной формой:\n' + problems.join('\n'));
});

test('ни одна кнопка не ведёт на пустой callback_data', async () => {
  const bad = [];
  for (const cb of CASES) {
    const reply = await session.press(cb);
    for (const row of reply?.markup || []) {
      for (const btn of row) {
        if (btn.callback_data === '') bad.push(`${cb} → «${btn.text}» пустой cb`);
        if (!btn.text || !btn.text.trim()) bad.push(`${cb} → кнопка без подписи`);
      }
    }
  }
  assert.deepEqual(bad, []);
});
