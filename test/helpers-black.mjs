/**
 * test/helpers-black.mjs — инфраструктура НЕЗАВИСИМЫХ black-box тестов.
 *
 * Ничего из логики продукта здесь не повторяется:
 *   - база создаётся публичным openDb() + migrate() из lib/db.mjs;
 *   - данные кладутся прямым SQL (сиды), а проверяются публичные функции
 *     lib/finance.mjs и lib/export.mjs;
 *   - CSV разбирается своим маленьким парсером (это инструмент проверки,
 *     а не копия csvField), чтобы проверять экранирование независимо;
 *   - e2e-сценарий бота запускается ровно тем входом, который описан в ТЗ:
 *     `node bot.mjs --self-test` (SPEC п. 12), но на временной БД, чтобы
 *     потом читать её состояние прямым SQL.
 *
 * Зависимости: только node:*.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDb, migrate } from '../lib/db.mjs';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Свежая in-memory база с применёнными миграциями продукта. */
export function freshDb() {
  const handle = openDb(':memory:');
  migrate(handle);
  return handle;
}

export function all(handle, sql, ...args) {
  return handle.all(sql, ...args);
}

export function one(handle, sql, ...args) {
  return handle.get(sql, ...args);
}

/**
 * Участник. id намеренно ≥ 100 — бот нумерует людей с 100
 * (sqlite_sequence), и leads.partner ссылается на people(id).
 */
export function addPerson(handle, {
  id,
  tg = 900000 + id,
  name = `Участник ${id}`,
  ref = null,
  phone = null,
  payout = null,
  payoutCard = null,
  payoutBank = null,
} = {}) {
  handle.run(
    `INSERT INTO people(id, tg, name, ref, phone, payout, payout_card, payout_bank)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id, tg, name, ref, phone, payout, payoutCard, payoutBank,
  );
  return id;
}

/** Заявка (ученик) участника partner. */
export function addLead(handle, {
  id,
  partner,
  tg = 800000 + id,
  name = `Ученик ${id}`,
  status = 'оплачена',
  createdAt = null,
} = {}) {
  handle.run(
    `INSERT INTO leads(id, partner, tg, name, comment, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id, partner, tg, name, 'тестовая заявка', status, createdAt,
  );
  return id;
}

/** Начисление напрямую — для подготовки выгрузок без вызова finance. */
export function addAccrual(handle, {
  lead,
  partner,
  amount,
  level = 1,
  paid = 0,
  paidAmount = 0,
  operationKey = null,
  createdAt = null,
  paidAt = null,
}) {
  handle.run(
    `INSERT INTO finance(lead, partner, amount, level, operation_key, paid, paid_amount, created_at, paid_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    lead, partner, amount, level, operationKey, paid, paidAmount, createdAt, paidAt,
  );
}

export function addPayout(handle, { lead, partner, amount, level = 1, paidAt }) {
  handle.run(
    'INSERT INTO payouts(lead, partner, amount, level, paid_at) VALUES (?, ?, ?, ?, ?)',
    lead, partner, amount, level, paidAt,
  );
}

/**
 * Минимальный независимый CSV-парсер: BOM, CRLF, ';', кавычки с удвоением.
 * Возвращает массив массивов строк (первая строка — заголовок).
 */
export function parseCsv(text) {
  let source = String(text);
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let started = false;

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      started = true;
    } else if (char === ';') {
      row.push(field);
      field = '';
      started = true;
    } else if (char === '\r' && source[i + 1] === '\n') {
      if (started || field !== '') {
        row.push(field);
        rows.push(row);
      }
      row = [];
      field = '';
      started = false;
      i += 1;
    } else {
      field += char;
    }
  }
  if (started || field !== '') {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Значение колонки по имени заголовка. */
export function cell(row, header, name) {
  const index = header.indexOf(name);
  if (index < 0) throw new Error(`В CSV нет колонки «${name}»`);
  return row[index];
}

/**
 * Запускает `node bot.mjs --self-test` на временной БД и возвращает путь к ней.
 * Тот же вход, что в SPEC п. 12, но состояние сохраняется на диск и читается
 * потом независимо, прямым SQL.
 */
export function runBotSelfTest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-black-'));
  const dbPath = path.join(dir, 'bot.sqlite');
  const logPath = path.join(dir, 'bot.log');
  const result = spawnSync(process.execPath, ['bot.mjs', '--self-test'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, BOT_DB: dbPath, BOT_LOG_FILE: logPath },
    encoding: 'utf8',
    timeout: 120000,
  });
  return {
    dir,
    dbPath,
    logPath,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    cleanup() {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* нечего чистить */ }
    },
  };
}
