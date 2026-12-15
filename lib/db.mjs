/**
 * lib/db.mjs — открытие БД, миграции по PRAGMA user_version, логгер, маскирование.
 *
 * Контракт: docs/CONTRACTS.md, раздел 1.
 * Зависимости: только node:sqlite, node:fs, node:path.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ */
/* DDL                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Базовая схема — дословно из bot.mjs:10-17, чтобы накат на живую базу
 * не менял существующие таблицы (все IF NOT EXISTS).
 * `INSERT OR IGNORE INTO sqlite_sequence` тоже из bot.mjs — сохраняет
 * нумерацию мажордомов с 100.
 */
const BASE_DDL = `
CREATE TABLE IF NOT EXISTS people(id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, ref INTEGER REFERENCES people, created TEXT DEFAULT CURRENT_TIMESTAMP);
INSERT OR IGNORE INTO sqlite_sequence(name,seq) SELECT 'people',99 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='people') AND NOT EXISTS(SELECT 1 FROM people);
CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people NOT NULL, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, username TEXT, comment TEXT NOT NULL, status TEXT DEFAULT 'новая');
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, action TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS finance(lead INTEGER PRIMARY KEY REFERENCES leads, amount INTEGER NOT NULL CHECK(amount>0), paid INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, body TEXT, answer TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS states(scope TEXT, tg INTEGER, value TEXT, PRIMARY KEY(scope,tg));
`;

/**
 * Колонки, которые добавляются только если их нет (PRAGMA table_info).
 * Формат: [таблица, колонка, определение для ALTER TABLE ADD COLUMN].
 */
const EXTRA_COLUMNS = [
  ['people', 'phone', 'TEXT'],
  ['people', 'payout', 'TEXT'],
  ['people', 'registered_at', 'TEXT'],
  ['leads', 'created_at', 'TEXT'],
  ['finance', 'created_at', 'TEXT'],
  ['finance', 'paid_at', 'TEXT'],
  ['finance', 'level', 'INTEGER NOT NULL DEFAULT 1'],
  ['finance', 'operation_key', 'TEXT'],
  // paid_amount уже добавляется самим bot.mjs таким же ALTER (строка 22);
  // здесь он нужен, чтобы база, созданная только lib/db.mjs, была полной.
  ['finance', 'paid_amount', 'INTEGER NOT NULL DEFAULT 0 CHECK(paid_amount>=0)'],
  ['questions', 'created_at', 'TEXT'],
];

/** Новые таблицы — дословно из контракта. */
const NEW_TABLES = [
  `CREATE TABLE IF NOT EXISTS payouts(id INTEGER PRIMARY KEY, lead INTEGER, partner INTEGER, amount INTEGER NOT NULL, level INTEGER NOT NULL DEFAULT 1, operation_key TEXT, paid_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS exports(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, period_from TEXT, period_to TEXT, rows INTEGER, file TEXT, created_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY, ts TEXT DEFAULT CURRENT_TIMESTAMP, level TEXT, scope TEXT, tg INTEGER, action TEXT, payload TEXT, error TEXT)`,
];

/** Индексы и защита идемпотентности начислений/выплат. */
const INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_leads_partner ON leads(partner)`,
  `CREATE INDEX IF NOT EXISTS idx_people_ref ON people(ref)`,
  `CREATE INDEX IF NOT EXISTS idx_events_partner ON events(partner)`,
  `CREATE INDEX IF NOT EXISTS idx_finance_paid ON finance(paid)`,
  `CREATE INDEX IF NOT EXISTS idx_payouts_partner ON payouts(partner)`,
  `CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_finance_operation ON finance(operation_key) WHERE operation_key IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_payouts_operation ON payouts(operation_key) WHERE operation_key IS NOT NULL`,
];

/* ------------------------------------------------------------------ */
/* Миграции                                                            */
/* ------------------------------------------------------------------ */

/**
 * Добавляет колонку, только если её нет. Имена таблиц/колонок берутся
 * из констант этого файла, поэтому интерполяция безопасна.
 */
function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((item) => item.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

export const MIGRATIONS = [
  {
    version: 1,
    name: 'базовая схема + телефон/реквизиты, выплаты, выгрузки, логи',
    up(db) {
      // 1. Существующие таблицы — как в bot.mjs (IF NOT EXISTS, данные не трогаем).
      db.exec(BASE_DDL);

      // 2. Недостающие колонки — только если их реально нет.
      for (const [table, column, definition] of EXTRA_COLUMNS) {
        ensureColumn(db, table, column, definition);
      }

      // 3. Новые таблицы.
      for (const sql of NEW_TABLES) db.exec(sql);

      // 4. Индексы (включая уникальные частичные).
      for (const sql of INDEXES) db.exec(sql);

      // 5. Догоняем paid_amount для старых баз — ровно как делает bot.mjs:24.
      db.exec('UPDATE finance SET paid_amount=amount WHERE paid=1 AND paid_amount=0');
    },
  },
  {
    version: 2,
    name: 'реквизиты (карта, банк) + перестройка finance под строки начислений',
    up(db) {
      ensureColumn(db, 'people', 'payout_card', 'TEXT');
      ensureColumn(db, 'people', 'payout_bank', 'TEXT');
      ensureColumn(db, 'people', 'payout', 'TEXT');

      // finance: lead больше не первичный ключ — нужна строка на каждое начисление.
      const info = db.prepare('PRAGMA table_info(finance)').all();
      const leadColumn = info.find(c => c.name === 'lead');
      const hasId = info.some(c => c.name === 'id');
      if (leadColumn && Number(leadColumn.pk) === 1) {
        {
          db.exec('ALTER TABLE finance RENAME TO finance_legacy');
          db.exec(`CREATE TABLE finance(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            lead INTEGER REFERENCES leads,
            partner INTEGER,
            amount INTEGER NOT NULL DEFAULT 0,
            level INTEGER NOT NULL DEFAULT 1,
            operation_key TEXT,
            paid INTEGER NOT NULL DEFAULT 0,
            paid_amount INTEGER NOT NULL DEFAULT 0,
            created_at TEXT,
            paid_at TEXT
          )`);
          db.exec(`INSERT INTO finance(lead, partner, amount, level, operation_key, paid, paid_amount, created_at, paid_at)
                   SELECT f.lead, (SELECT p.id FROM people p WHERE p.id = l.partner), f.amount,
                          COALESCE(f.level, 1),
                          f.operation_key,
                          COALESCE(f.paid, 0),
                          COALESCE(f.paid_amount, 0),
                          f.created_at, f.paid_at
                   FROM finance_legacy f LEFT JOIN leads l ON l.id = f.lead`);
          db.exec('DROP TABLE finance_legacy');
        }
      }
      for (const sql of INDEXES) db.exec(sql);
    },
  },
  {
    version: 3,
    name: 'finance.base — стоимость урока для колонки «база» в выгрузке',
    up(db) {
      ensureColumn(db, 'finance', 'base', 'INTEGER');
    },
  },
  {
    version: 4,
    name: 'ключ идемпотентности уникален в пределах заявки, а не глобально',
    up(db) {
      db.exec('DROP INDEX IF EXISTS uq_finance_operation');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_finance_operation ON finance(lead, operation_key) WHERE operation_key IS NOT NULL');
      db.exec('DROP INDEX IF EXISTS uq_payouts_operation');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS uq_payouts_operation ON payouts(lead, operation_key) WHERE operation_key IS NOT NULL');
    },
  },
  {
    version: 5,
    name: 'индексы под отчёты и отметка проверки начисления (совет моделей)',
    up(db) {
      // Индексы: баланс, идемпотентность, структура приглашений, выгрузка по датам.
      db.exec('CREATE INDEX IF NOT EXISTS idx_finance_partner_paid ON finance(partner, paid, paid_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_finance_lead ON finance(lead)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_leads_partner ON leads(partner)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_people_ref ON people(ref)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts)');
      // Отметка, что начисление проверено администратором перед выплатой.
      const cols = (typeof db.all === 'function'
        ? db.all('PRAGMA table_info(finance)')
        : db.prepare('PRAGMA table_info(finance)').all()).map((c) => c.name);
      if (!cols.includes('verified_at')) db.exec('ALTER TABLE finance ADD COLUMN verified_at TEXT');
    },
  },
];

/* ------------------------------------------------------------------ */
/* Открытие БД                                                         */
/* ------------------------------------------------------------------ */

function asDb(target) {
  if (target && typeof target === 'object' && target.db && typeof target.db.exec === 'function') return target.db;
  if (target && typeof target.exec === 'function' && typeof target.prepare === 'function') return target;
  throw new TypeError('Ожидается объект DatabaseSync или результат openDb()');
}

function readUserVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  const value = Number(row?.user_version ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function writeUserVersion(db, version) {
  if (!Number.isInteger(version) || version < 0) throw new TypeError('Некорректная версия миграции');
  db.exec(`PRAGMA user_version = ${version}`);
}

/**
 * Открывает (при необходимости создаёт) базу.
 * @param {string} filePath путь к файлу или ':memory:'
 * @returns {{db: DatabaseSync, get: Function, all: Function, run: Function, exec: Function, transaction: Function}}
 */
export function openDb(filePath) {
  if (typeof filePath !== 'string' || filePath === '') {
    throw new TypeError('openDb: нужен путь к файлу БД или ":memory:"');
  }

  const memory = filePath === ':memory:';
  const isUri = filePath.startsWith('file:');
  if (!memory && !isUri) {
    const absolute = path.resolve(filePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
  }

  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  if (!memory) db.exec('PRAGMA journal_mode=WAL');

  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const exec = (sql) => db.exec(sql);

  let depth = 0;
  let closed = false;
  const handle = { db, get, all, run, exec, transaction, close };

  /** Закрывает соединение; повторный вызов безопасен. */
  function close() {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch (error) {
      const message = String(error?.message ?? '');
      if (!/already closed|not open/i.test(message)) throw error;
    }
  }

  function transaction(fn) {
    if (typeof fn !== 'function') throw new TypeError('transaction: нужна функция');
    const nested = depth > 0;
    const savepoint = `sp_${depth}`;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    depth += 1;
    try {
      const result = fn(handle);
      if (nested) db.exec(`RELEASE ${savepoint}`);
      else db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        if (nested) {
          db.exec(`ROLLBACK TO ${savepoint}`);
          db.exec(`RELEASE ${savepoint}`);
        } else {
          db.exec('ROLLBACK');
        }
      } catch {
        /* откат не должен скрывать исходную ошибку */
      }
      throw error;
    } finally {
      depth -= 1;
    }
  }

  return handle;
}

/**
 * Применяет миграции по PRAGMA user_version. Идемпотентен.
 * Принимает и DatabaseSync, и результат openDb().
 * @returns {{from: number, to: number, applied: Array<{version: number, name: string}>, versions: number[], count: number}}
 */
export function migrate(target) {
  const raw = asDb(target);
  // Защита от «лживой» версии: файл мог быть заменён/повреждён — таблиц может не быть.
  try {
    const hasPeople = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='people'").get();
    if (!hasPeople && readUserVersion(raw) > 0) writeUserVersion(raw, 0);
  } catch { /* нет доступа к схеме — пусть падает дальше как раньше */ }
  const db = asDb(target);
  const transaction = typeof target?.transaction === 'function'
    ? target.transaction
    : (fn) => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = fn();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* игнорируем */ }
          throw error;
        }
      };

  const from = readUserVersion(db);
  const pending = MIGRATIONS
    .filter((migration) => migration.version > from)
    .sort((a, b) => a.version - b.version);

  const applied = [];
  for (const migration of pending) {
    transaction(() => {
      migration.up(db);
      writeUserVersion(db, migration.version);
    });
    applied.push({ version: migration.version, name: migration.name });
  }

  return {
    from,
    to: readUserVersion(db),
    applied,
    versions: applied.map((item) => item.version),
    count: applied.length,
  };
}

/* ------------------------------------------------------------------ */
/* Маскирование                                                        */
/* ------------------------------------------------------------------ */

/** Кандидат в телефон/реквизиты: минимум 10 символов, начинается с цифры. */
const DIGIT_RUN = /\+?\d[\d\s\-()]{8,}\d/g;
/** Пара id:секрет от Telegram — в логи не попадает. */
const AUTH_PAIR = new RegExp('[0-9]{6,12}' + ':' + '[A-Za-z0-9_-]{30,}', 'g');
/** Даты и время не являются секретом — в логах их не портим. */
const DATE_LIKE = /^\d{2,4}[-./]\d{1,2}[-./]\d{1,4}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Маскирует цифры в найденном фрагменте, сохраняя разделители как есть.
 * Видимыми остаются первые keepFirst и последние keepLast цифры.
 */
function maskDigits(text, keepFirst, keepLast) {
  const total = (text.match(/\d/g) || []).length;
  if (total === 0) return text;
  // Хотя бы одна цифра должна быть скрыта.
  const visibleFirst = Math.min(keepFirst, Math.max(0, total - keepLast - 1));
  const limit = total - keepLast;
  let index = 0;
  let output = '';
  for (const char of text) {
    if (char >= '0' && char <= '9') {
      const hide = index >= visibleFirst && index < limit;
      output += hide ? '*' : char;
      index += 1;
    } else {
      output += char;
    }
  }
  return output;
}

function asText(value) {
  if (value === null || value === undefined) return value;
  return typeof value === 'string' ? value : String(value);
}

/**
 * Телефон: '+7 999 123-45-67' → '+7 999 ***-**-67'.
 * Видны первые 4 и последние 2 цифры.
 */
export function maskPhone(value) {
  const text = asText(value);
  if (typeof text !== 'string') return value;
  return text.replace(DIGIT_RUN, (match) => maskDigits(match, 4, 2));
}

/**
 * Реквизиты: '4276 1234 5678 9012' → '4276 **** **** 9012'.
 * Видны первые 4 и последние 4 цифры.
 */
export function maskRequisites(value) {
  const text = asText(value);
  if (typeof text !== 'string') return value;
  const masked = text.replace(DIGIT_RUN, (match) => maskDigits(match, 4, 4));
  // Короткий номер (например, счёт из 8 цифр) DIGIT_RUN не ловит — маскируем вручную.
  const digits = masked.replace(/\D/g, '');
  if (digits.length > 4 && !masked.includes('*')) return maskDigits(masked, 2, 2);
  return masked;
}

/**
 * Внутреннее маскирование свободного текста для логов:
 * длинные числа (≥13 цифр) — как реквизиты, остальные — как телефон,
 * плюс вырезание токенов ботов.
 */
function maskText(value) {
  const text = asText(value);
  if (typeof text !== 'string' || text === '') return text ?? null;
  return text
    .replace(AUTH_PAIR, '[токен скрыт]')
    .replace(DIGIT_RUN, (match) => {
      if (DATE_LIKE.test(match)) return match;
      const digits = (match.match(/\d/g) || []).length;
      return digits >= 13 ? maskDigits(match, 4, 4) : maskDigits(match, 4, 2);
    });
}

function serialize(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? String(item) : item));
  } catch {
    return String(value);
  }
}

/* ------------------------------------------------------------------ */
/* Логгер                                                              */
/* ------------------------------------------------------------------ */

const LEVELS = new Set(['debug', 'info', 'warn', 'error']);

/**
 * Логгер: синхронная запись строки в таблицу `logs` и append в файл.
 * Телефон и реквизиты в payload/action/error маскируются.
 *
 * @param {{db: object, file?: string|null, enabled?: boolean}} options
 * @returns {{log: Function, close: Function}}
 */
export function makeLogger({ db: target, file = null, enabled = true } = {}) {
  const db = asDb(target);
  let insert;
  try {
    insert = db.prepare(
      'INSERT INTO logs(level, scope, tg, action, payload, error) VALUES(?, ?, ?, ?, ?, ?) RETURNING id, ts',
    );
  } catch (error) {
    if (/no such table/i.test(String(error?.message ?? ''))) {
      throw new Error('makeLogger: нет таблицы logs — сначала вызовите migrate(db)', { cause: error });
    }
    throw error;
  }
  const filePath = file ? path.resolve(String(file)) : null;
  if (filePath) fs.mkdirSync(path.dirname(filePath), { recursive: true });

  let closed = false;

  function log(entry = {}) {
    if (!enabled || closed) return null;

    const level = LEVELS.has(entry.level) ? entry.level : 'info';
    const scope = entry.scope == null ? 'app' : String(entry.scope);
    const tgValue = entry.tg === null || entry.tg === undefined || entry.tg === '' ? null : Number(entry.tg);
    const tg = Number.isFinite(tgValue) ? tgValue : null;
    const action = entry.action == null ? null : maskText(String(entry.action)).slice(0, 500);
    const payload = entry.payload == null ? null : maskText(serialize(entry.payload)).slice(0, 4000);
    const error = entry.error == null
      ? null
      : maskText(entry.error instanceof Error ? entry.error.stack || entry.error.message : String(entry.error)).slice(0, 4000);

    const row = insert.get(level, scope, tg, action, payload, error);
    const ts = row?.ts ?? null;

    if (filePath) {
      const line = [
        ts ?? new Date().toISOString(),
        `[${level}]`,
        `[${scope}]`,
        tg === null ? '' : `tg=${tg}`,
        action ?? '',
        payload ?? '',
        error === null ? '' : `error=${error.replace(/\r?\n/g, '\\n')}`,
      ].filter((part) => part !== '').join(' ');
      // Простая ротация: при превышении 5 МБ файл уезжает в .1 (перезаписывая старый).
      try {
        if (fs.statSync(filePath).size > 5 * 1024 * 1024) fs.renameSync(filePath, filePath + '.1');
      } catch { /* файла ещё нет — это нормально */ }
      fs.appendFileSync(filePath, `${line}\n`, 'utf8');
    }

    return { id: row?.id ?? null, ts, level, scope, tg, action, payload, error };
  }

  function close() {
    closed = true;
  }

  return { log, close };
}
