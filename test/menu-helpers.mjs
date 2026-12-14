/**
 * test/menu-helpers.mjs — минимальный харнесс для проверки меню участника.
 *
 * Зачем он нужен: bot.mjs — монолит без экспортов. Просто импортировать его
 * нельзя: модуль сразу выполняет один из трёх сценариев (`--self-test`,
 * `--owner-code` или реальный polling Telegram), а функция `partner()`,
 * которая обрабатывает callback-и, наружу не отдаётся.
 *
 * Поэтому харнесс при запуске:
 *   1) делает ВРЕМЕННУЮ копию bot.mjs в os.tmpdir();
 *   2) отрезает в копии блок запуска (всё, что начинается с проверки
 *      `--self-test`) и дописывает `export` нужных функций;
 *   3) импортирует копию с BOT_DB=':memory:' и подменяет globalThis.fetch
 *      мок-функцией, которая складывает отправленные сообщения в массив.
 *
 * Продуктовые файлы (bot.mjs, content.mjs, lib/**) не изменяются: копия
 * существует только на время прогона и удаляется в close(). Относительные
 * импорты копии (./content.mjs, ./lib/*.mjs) разрешаются симлинками на
 * настоящие файлы проекта.
 *
 * Зависимости: только node:*.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** С этой строки в bot.mjs начинается блок запуска — его в копии отрезаем. */
const BOOTSTRAP_MARKER = "\nif (process.argv.includes('--self-test')) {";

/**
 * Поднимает «меню-сессию»: временную копию бота с мок-Telegram.
 * Возвращает объект с методами press/say/seedPerson/close.
 */
export async function openMenuSession() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-harness-'));
  const probePath = path.join(dir, 'bot-probe.mjs');

  try {
    const source = fs.readFileSync(path.join(PROJECT_ROOT, 'bot.mjs'), 'utf8');
    const cut = source.indexOf(BOOTSTRAP_MARKER);
    if (cut < 0) {
      throw new Error(
        'menu-helpers: в bot.mjs не найден блок запуска "if (process.argv.includes(\'--self-test\'))" — '
        + 'харнесс не может безопасно загрузить обработчики без запуска бота. Обнови test/menu-helpers.mjs.',
      );
    }
    const probe = source.slice(0, cut)
      + '\nexport { partner, admin, partnerMenu, db, run, get };\n';
    fs.writeFileSync(probePath, probe);

    // Копия лежит в tmp, а импорты в bot.mjs относительные — подкладываем симлинки.
    // Любые локальные модули проекта (content.mjs, content-faq.mjs, lib/) — симлинками,
    // чтобы новые файлы не ломали харнесс.
    for (const entry of fs.readdirSync(PROJECT_ROOT)) {
      if (/^(content[\w-]*\.mjs)$/.test(entry)) {
        fs.symlinkSync(path.join(PROJECT_ROOT, entry), path.join(dir, entry));
      }
    }
    fs.symlinkSync(path.join(PROJECT_ROOT, 'lib'), path.join(dir, 'lib'), 'dir');

    // BOT_DB важнее argv: гарантируем in-memory базу, живую data.sqlite не трогаем.
    const savedDb = process.env.BOT_DB;
    const savedLog = process.env.BOT_LOG_FILE;
    process.env.BOT_DB = ':memory:';
    process.env.BOT_LOG_FILE = '';
    let bot;
    try {
      bot = await import(pathToFileURL(probePath).href);
    } finally {
      if (savedDb === undefined) delete process.env.BOT_DB;
      else process.env.BOT_DB = savedDb;
      if (savedLog === undefined) delete process.env.BOT_LOG_FILE;
      else process.env.BOT_LOG_FILE = savedLog;
    }

    const sent = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async (_url, options = {}) => {
      const body = options.body;
      if (typeof body === 'string') {
        try { sent.push(JSON.parse(body)); } catch { sent.push({ raw: String(body) }); }
      } else {
        sent.push({ raw: true });
      }
      return { json: async () => ({ ok: true, result: {} }) };
    };

    const user = { id: 900900, first_name: 'Тест Меню' };
    bot.run('INSERT INTO people(id,tg,name) VALUES(?,?,?)', 900, user.id, user.first_name);

    /** Последнее отправленное сообщение → страница в терминах харнесса. */
    function page() {
      const last = sent.at(-1) || null;
      const markup = last?.reply_markup?.inline_keyboard || [];
      const buttons = markup.flat();
      return {
        sends: sent.length,
        texts: sent.map(message => message.text || ''),
        text: last?.text || '',
        markup,
        buttons,
        cbs: buttons.map(item => item.callback_data).filter(value => value !== undefined),
      };
    }

    /**
     * Вызвать обработчик бота от имени произвольного пользователя и вернуть страницу.
     * handler — одна из функций bot.mjs: partner(user, txt, cb) или admin(user, txt, cb).
     */
    async function call(handler, actor, cb, txt) {
      sent.length = 0;
      await handler(actor, txt, cb);
      return page();
    }

    /** Набор методов «нажать/написать» для конкретного пользователя-актора. */
    function forActor(actor) {
      return {
        actor,
        /** Нажать inline-кнопку с данным callback_data. */
        press: cb => call(bot.partner, actor, cb, ''),
        /** Отправить текстовое сообщение (например, /start). */
        say: txt => call(bot.partner, actor, '', txt),
      };
    }

    return {
      user,
      /** Нажать inline-кнопку с данным callback_data (от имени user). */
      press: cb => forActor(user).press(cb),
      /** Отправить текстовое сообщение (например, /start) от имени user. */
      say: txt => forActor(user).say(txt),
      /** Тот же интерфейс press/say, но от имени другого пользователя. */
      as: actor => forActor(actor),
      /** Написать/нажать в АДМИН-боте от имени actor (владелец задаётся сидом settings.owner). */
      admin: (actor, txt = '', cb = undefined) => call(bot.admin, actor, cb, txt),
      /** Нажать inline-кнопку админ-бота. */
      adminPress: (actor, cb) => call(bot.admin, actor, cb, ''),
      /** Прямой SQL к in-memory базе — только для фикстур и проверок состояния, не для тестов логики. */
      run: bot.run,
      get: bot.get,
      all: (sql, ...args) => bot.db.prepare(sql).all(...args),
      /** Досеять участника прямым SQL — фикстура, а не проверка логики. */
      seedPerson({ id, tg, name } = {}) {
        bot.run('INSERT INTO people(id,tg,name) VALUES(?,?,?)', id, tg, name);
        return { id, tg, name };
      },
      async close() {
        globalThis.fetch = previousFetch;
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
