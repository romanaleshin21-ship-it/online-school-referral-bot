/**
 * lib/finance.mjs — начисления, выплаты и дерево рефералов.
 *
 * Правила (docs/CONTRACTS.md, раздел 2 и таблица «Согласованные правила»):
 *  - уровень 1: 20 % от стоимости проведённого и оплаченного урока,
 *    потолок 2 000 ₽ на ученика (кумулятивно по заявке);
 *  - уровень 2: 5 % от НАЧИСЛЕННОЙ суммы уровня 1 (не от стоимости урока),
 *    свой потолок 2 000 ₽ на ученика, отдельно от уровня 1;
 *  - третий уровень не начисляется и не показывается;
 *  - пригласивший ищется по people.ref; самопривязка (A→A) и циклы (A→B→A)
 *    начисления не дают;
 *  - суммы — целые рубли (Math.round), никаких float-накоплений;
 *  - идемпотентность — по уникальному finance.operation_key.
 *
 * Модуль намеренно не импортирует lib/db.mjs: работает с любым объектом db,
 * у которого есть prepare() (node:sqlite DatabaseSync или обёртка из openDb).
 */

export const RATES = { level1: 0.20, level2: 0.05 };
export const CAPS = { level1: 2000, level2: 2000 };

const LEVEL2_KEY_SUFFIX = '#l2';
const MAX_DEPTH = 2;

/* ------------------------------------------------------------------ */
/* Внутренние помощники                                                */
/* ------------------------------------------------------------------ */

function assertDb(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('Не передан объект базы данных (нет db.prepare)');
  }
}

/** Целые рубли, без отрицательных значений. */
function toRub(value, label) {
  // Деньги — только число или строка из цифр. null, '', true, массивы и объекты — не деньги.
  const isNumber = typeof value === 'number';
  const isNumericString = typeof value === 'string' && /^\s*\d+(?:[.,]\d+)?\s*$/.test(value);
  if (!isNumber && !isNumericString) {
    throw new Error(`${label}: ожидается неотрицательное число рублей`);
  }
  const num = isNumber ? value : Number(value.replace(',', '.'));
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${label}: ожидается неотрицательное число рублей`);
  }
  return Math.round(num);
}

function toPositiveId(value, label) {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${label}: ожидается положительное целое`);
  }
  return num;
}

const ISO_LIKE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/** ISO-время: принимает Date, ISO-строку или ничего (тогда «сейчас»). */
function stamp(now) {
  if (now === undefined || now === null) return new Date().toISOString();
  if (now instanceof Date) {
    if (Number.isNaN(now.getTime())) throw new Error('now: некорректная дата');
    return now.toISOString();
  }
  const text = String(now);
  if (ISO_LIKE.test(text)) {
    const date = new Date(text);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return text;
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function columnsOf(db, table) {
  // Для несуществующей таблицы PRAGMA возвращает пустой список, не ошибку.
  return db.prepare(`PRAGMA table_info(${table})`).all().map(column => String(column.name));
}

/**
 * Реальная схема БД: миграция делается отдельным модулем (lib/db.mjs),
 * поэтому колонки проверяются на месте, а не предполагаются.
 */
function readSchema(db) {
  const finance = new Set(columnsOf(db, 'finance'));
  const payouts = new Set(columnsOf(db, 'payouts'));
  return {
    financeLevel: finance.has('level'),
    financeOperationKey: finance.has('operation_key'),
    financePartner: finance.has('partner'),
    financePaidAmount: finance.has('paid_amount'),
    financePaidAt: finance.has('paid_at'),
    financeCreatedAt: finance.has('created_at'),
    financeBase: finance.has('base'),
    financeId: finance.has('id'),
    payouts: hasTable(db, 'payouts'),
    payoutOperationKey: payouts.has('operation_key'),
  };
}

/** Транзакция «как есть»: BEGIN/COMMIT, а без db.exec — обычный вызов. */
function atomic(db, fn) {
  if (typeof db.exec !== 'function') return fn();
  let started = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    started = true;
  } catch {
    started = false; // уже внутри транзакции вызывающего — не мешаем
  }
  try {
    const result = fn();
    if (started) db.exec('COMMIT');
    return result;
  } catch (error) {
    if (started) {
      try { db.exec('ROLLBACK'); } catch { /* ничего не поделать */ }
    }
    throw error;
  }
}

function personById(db, id) {
  const num = Number(id);
  if (!Number.isInteger(num) || num <= 0) return undefined;
  return db.prepare('SELECT id, name, ref FROM people WHERE id = ?').get(num);
}

/**
 * Второй уровень: пригласивший партнёра уровня 1 (people.ref).
 * Возвращает id или null, если пригласившего нет либо обнаружен цикл/самопривязка.
 */
function resolveLevel2Partner(db, level1Id) {
  const first = personById(db, level1Id);
  if (!first) return null;
  const refId = first.ref == null ? null : Number(first.ref);
  if (!Number.isInteger(refId) || refId <= 0) return null;   // пригласившего нет
  if (refId === Number(first.id)) return null;               // самопривязка A→A
  const second = personById(db, refId);
  if (!second) return null;                                  // битая ссылка
  // Цикл: обходим всю цепочку приглашений и проверяем, не возвращаемся ли назад.
  const seen = new Set([Number(first.id)]);
  let cursorId = refId;
  let secondId = null;
  let guard = 0;
  while (cursorId != null && guard < 64) {
    if (seen.has(cursorId)) return null;      // A→B→A и любой другой цикл
    seen.add(cursorId);
    if (secondId === null) secondId = cursorId; // первый шаг — это второй уровень
    const node = personById(db, cursorId);
    const next = node && node.ref != null ? Number(node.ref) : null;
    cursorId = Number.isInteger(next) && next > 0 ? next : null;
    guard += 1;
  }
  return secondId;
}

function findAccrual(db, schema, operationKey, leadId) {
  if (!schema.financeOperationKey) return undefined;
  // Ключ уникален в пределах заявки: одинаковый eventKey у разных учеников не должен блокировать друг друга.
  return db.prepare('SELECT * FROM finance WHERE operation_key = ? AND lead = ?').get(operationKey, Number(leadId));
}

/** Кумулятивно начислено по заявке (ученику) на данном уровне. */
function accruedSum(db, schema, leadId, level) {
  if (!schema.financeLevel) return 0;
  const row = db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM finance WHERE lead = ? AND level = ?')
    .get(Number(leadId), Number(level));
  return Number(row?.total ?? 0);
}

function insertAccrual(db, schema, { leadId, partnerId, amount, level, operationKey, now, base = null }) {
  const columns = ['lead', 'amount', 'paid', 'level', 'operation_key'];
  const values = [Number(leadId), Math.round(amount), 0, Number(level), operationKey];
  if (schema.financeBase) { columns.push('base'); values.push(base == null ? null : Math.round(base)); }
  if (schema.financePartner) { columns.push('partner'); values.push(partnerId == null ? null : Number(partnerId)); }
  if (schema.financePaidAmount) { columns.push('paid_amount'); values.push(0); }
  if (schema.financeCreatedAt) { columns.push('created_at'); values.push(now); }
  const placeholders = columns.map(() => '?').join(', ');
  db.prepare(`INSERT INTO finance (${columns.join(', ')}) VALUES (${placeholders})`).run(...values);
}

/** Партнёр конкретной строки начисления (finance.partner, иначе вывод по дереву). */
function partnerOfAccrual(db, schema, row, lead) {
  if (schema.financePartner && row.partner != null) return Number(row.partner);
  const level = schema.financeLevel ? (Number(row.level) || 1) : 1;
  if (level === 1) return Number(lead.partner);
  if (level === 2) return resolveLevel2Partner(db, Number(lead.partner));
  return null;
}

/* ------------------------------------------------------------------ */
/* 1. Начисление за урок                                               */
/* ------------------------------------------------------------------ */

/**
 * Начисляет комиссию за проведённый и оплаченный урок.
 *
 * @param {object}  params
 * @param {object}  params.db
 * @param {number}  params.leadId        id заявки (ученика)
 * @param {number}  params.lessonCostRub стоимость урока в целых рублях
 * @param {string}  params.eventKey      уникальный ключ урока ('lesson:<lead>:<ISO>')
 * @param {string|Date} [params.now]
 * @returns {{ok:boolean, operationKey:string,
 *            level1:null|{partner:number, amount:number, capped:boolean},
 *            level2:null|{partner:number, amount:number, capped:boolean},
 *            alreadyExists:boolean, total:number, error?:string}}
 */
export function accrueLesson({ db, leadId, lessonCostRub, eventKey, now } = {}) {
  assertDb(db);
  const cost = toRub(lessonCostRub, 'Стоимость урока');
  const id = toPositiveId(leadId, 'leadId');
  if (typeof eventKey !== 'string' || eventKey.trim() === '') {
    throw new Error('Не задан eventKey урока');
  }
  // '#l2' — служебный суффикс второго уровня: в пользовательской метке его быть не должно.
  const key = eventKey.trim().replace(/#l2/gi, '-l2');
  const when = stamp(now);
  const schema = readSchema(db);

  if (!schema.financeLevel || !schema.financeOperationKey) {
    throw new Error('Схема finance не мигрирована: нужны колонки level и operation_key');
  }

  const lead = db.prepare('SELECT id, partner FROM leads WHERE id = ?').get(id);
  const empty = { ok: false, operationKey: key, level1: null, level2: null, alreadyExists: false, total: 0 };
  if (!lead) return { ...empty, error: 'заявка не найдена' };
  if (lead.partner == null) return { ...empty, error: 'у заявки нет пригласившего партнёра' };
  // Пригласивший должен существовать: иначе начисление уйдёт «в никуда».
  const partnerRow = db.prepare('SELECT id FROM people WHERE id = ?').get(Number(lead.partner));
  if (!partnerRow) return { ...empty, error: 'пригласивший не найден в базе' };

  const level1Key = key;
  const level2Key = key + LEVEL2_KEY_SUFFIX;
  const level1Row = findAccrual(db, schema, level1Key, id);
  const level2Row = findAccrual(db, schema, level2Key, id);

  // Полный повтор: уровень 1 уже есть И второго уровня либо не будет, либо он уже начислен.
  const possibleLevel2 = resolveLevel2Partner(db, Number(lead.partner));
  const fullRepeat = level1Row && (level2Row || possibleLevel2 == null);
  if (fullRepeat) {
    return { ok: true, operationKey: key, level1: null, level2: null, alreadyExists: true, total: 0 };
  }

  return atomic(db, () => {
    let amount1 = 0;
    if (level1Row) {
      // Частичный повтор: уровень 1 уже начислен, база для 5 % берётся из БД.
      amount1 = Number(level1Row.amount);
    } else {
      const already = accruedSum(db, schema, id, 1);
      const raw = Math.round(cost * RATES.level1);
      const room = Math.max(0, CAPS.level1 - already);
      amount1 = Math.min(raw, room);
      if (amount1 > 0) {
        insertAccrual(db, schema, {
          leadId: id, partnerId: Number(lead.partner), amount: amount1,
          level: 1, operationKey: level1Key, now: when, base: cost,
        });
      }
    }

    const already1 = level1Row ? 0 : accruedSum(db, schema, id, 1);
    const level1 = {
      partner: Number(lead.partner),
      amount: Math.round(amount1),
      capped: level1Row ? false : already1 >= CAPS.level1,
    };

    // Уровень 2 — 5 % от комиссии уровня 1, отдельный потолок на ученика.
    let level2 = null;
    if (!level2Row && amount1 > 0) {
      const secondId = resolveLevel2Partner(db, Number(lead.partner));
      if (secondId != null) {
        const already2 = accruedSum(db, schema, id, 2);
        const raw2 = Math.round(amount1 * RATES.level2);
        const room2 = Math.max(0, CAPS.level2 - already2);
        const amount2 = Math.min(raw2, room2);
        if (amount2 > 0) {
          insertAccrual(db, schema, {
            leadId: id, partnerId: secondId, amount: amount2,
            level: 2, operationKey: level2Key, now: when,
          });
        }
        level2 = {
          partner: secondId,
          amount: Math.round(amount2),
          capped: already2 + amount2 >= CAPS.level2,
        };
      }
    }

    return {
      ok: true,
      operationKey: key,
      level1,
      level2,
      alreadyExists: Boolean(level1Row),
      total: level1.amount + (level2?.amount ?? 0),
    };
  });
}

/* ------------------------------------------------------------------ */
/* 2. Выплата по заявке                                                */
/* ------------------------------------------------------------------ */

/**
 * Помечает все невыплаченные начисления заявки выплаченными:
 * пишет строки в payouts и обновляет finance.paid / paid_amount / paid_at.
 * Повторный вызов без новых начислений возвращает { amount: 0, rows: [] }.
 *
 * @returns {{ok:boolean, amount:number, rows:Array<{partner:number, amount:number, level:number}>, error?:string}}
 */
export function payoutLead({ db, leadId, now } = {}) {
  assertDb(db);
  const id = toPositiveId(leadId, 'leadId');
  const when = stamp(now);
  const schema = readSchema(db);

  if (!schema.payouts) {
    throw new Error('Таблица payouts не создана: выполните миграцию');
  }

  const lead = db.prepare('SELECT id, partner FROM leads WHERE id = ?').get(id);
  if (!lead) return { ok: false, amount: 0, rows: [], error: 'заявка не найдена' };

  return atomic(db, () => {
    const order = schema.financeId ? 'id' : 'rowid';
    const accruals = db.prepare(`SELECT * FROM finance WHERE lead = ? ORDER BY ${order}`).all(id);
    const rows = [];
    let total = 0;

    for (const accrual of accruals) {
      const level = schema.financeLevel ? (Number(accrual.level) || 1) : 1;
      const amount = Number(accrual.amount) || 0;
      let paidAmount = schema.financePaidAmount ? Number(accrual.paid_amount ?? 0) : 0;
      if (Number(accrual.paid) === 1 && paidAmount === 0) paidAmount = amount;
      const remaining = amount - paidAmount;
      if (remaining <= 0) continue;

      const partner = partnerOfAccrual(db, schema, accrual, lead);
      if (partner == null) continue; // битую строку пропускаем, остальные выплачиваем

      const financeKey = schema.financeOperationKey ? accrual.operation_key : null;
      const operationKey = `payout:${financeKey || `${id}:${level}:${accrual[schema.financeId ? 'id' : 'rowid']}`}`;

      const columns = ['lead', 'partner', 'amount', 'level', 'paid_at'];
      const values = [id, partner, Math.round(remaining), level, when];
      if (schema.payoutOperationKey) { columns.push('operation_key'); values.push(operationKey); }
      db.prepare(`INSERT INTO payouts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...values);

      const sets = ['paid = 1'];
      const params = [];
      if (schema.financePaidAmount) { sets.push('paid_amount = ?'); params.push(amount); }
      if (schema.financePaidAt) { sets.push('paid_at = ?'); params.push(when); }
      const whereColumn = schema.financeId ? 'id' : 'lead';
      const whereValue = schema.financeId ? Number(accrual.id) : id;
      db.prepare(`UPDATE finance SET ${sets.join(', ')} WHERE ${whereColumn} = ?`).run(...params, whereValue);

      total += Math.round(remaining);
      rows.push({ partner, amount: Math.round(remaining), level });
    }

    return { ok: true, amount: total, rows };
  });
}

/* ------------------------------------------------------------------ */
/* 3. Сводка по партнёру                                               */
/* ------------------------------------------------------------------ */

/**
 * Сводка финансов партнёра по уровням 1 и 2.
 * @returns {{accrued:number, pending:number, paid:number,
 *            level1:{accrued:number,pending:number,paid:number},
 *            level2:{accrued:number,pending:number,paid:number}}}
 */
export function financeSummary({ db, partnerId } = {}) {
  assertDb(db);
  const id = Number(partnerId);
  const bucket = () => ({ accrued: 0, pending: 0, paid: 0 });
  const level1 = bucket();
  const level2 = bucket();
  if (!Number.isInteger(id) || id <= 0) return { accrued: 0, pending: 0, paid: 0, level1, level2 };

  const schema = readSchema(db);
  const rows = db.prepare('SELECT f.*, l.partner AS lead_partner FROM finance f LEFT JOIN leads l ON l.id = f.lead').all();
  const refs = new Map(db.prepare('SELECT id, ref FROM people').all()
    .map(person => [Number(person.id), person.ref == null ? null : Number(person.ref)]));

  for (const row of rows) {
    const level = schema.financeLevel ? (Number(row.level) || 1) : 1;
    if (level !== 1 && level !== 2) continue; // третий уровень не учитываем

    let partner = schema.financePartner && row.partner != null ? Number(row.partner) : null;
    if (partner == null) {
      const leadPartner = Number(row.lead_partner);
      partner = level === 1 ? leadPartner : (refs.get(leadPartner) ?? null);
    }
    if (partner !== id) continue;

    const amount = Math.round(Number(row.amount) || 0);
    let paidAmount = schema.financePaidAmount ? Number(row.paid_amount ?? 0) : 0;
    if (Number(row.paid) === 1 && paidAmount === 0) paidAmount = amount;
    paidAmount = Math.min(Math.max(0, Math.round(paidAmount)), amount);

    const target = level === 1 ? level1 : level2;
    target.accrued += amount;
    target.paid += paidAmount;
    target.pending += amount - paidAmount;
  }

  return {
    accrued: level1.accrued + level2.accrued,
    pending: level1.pending + level2.pending,
    paid: level1.paid + level2.paid,
    level1,
    level2,
  };
}

/* ------------------------------------------------------------------ */
/* 4. Дерево рефералов                                                 */
/* ------------------------------------------------------------------ */

/**
 * Дерево приглашённых на два уровня вниз. Третий уровень не отдаётся
 * никогда, независимо от depth.
 * @returns {{level1:Array<{id:number,name:string}>,
 *            level2:Array<{id:number,name:string,via:number}>}}
 */
export function referralTree({ db, partnerId, depth = 2 } = {}) {
  assertDb(db);
  const result = { level1: [], level2: [] };
  const root = Number(partnerId);
  if (!Number.isInteger(root) || root <= 0) return result;

  const limit = Math.min(MAX_DEPTH, Math.max(1, Math.trunc(Number(depth)) || 1));
  if (limit < 1) return result;

  const seen = new Set([root]);
  result.level1 = db.prepare('SELECT id, name FROM people WHERE ref = ? ORDER BY id').all(root)
    .filter(person => {
      const personId = Number(person.id);
      if (seen.has(personId)) return false;
      seen.add(personId);
      return true;
    })
    .map(person => ({ id: Number(person.id), name: String(person.name ?? '') }));

  if (limit < 2 || result.level1.length === 0) return result;

  const parentIds = result.level1.map(person => person.id);
  const placeholders = parentIds.map(() => '?').join(', ');
  result.level2 = db.prepare(`SELECT id, name, ref FROM people WHERE ref IN (${placeholders}) ORDER BY id`)
    .all(...parentIds)
    .filter(person => {
      const personId = Number(person.id);
      if (seen.has(personId)) return false;
      seen.add(personId);
      return true;
    })
    .map(person => ({ id: Number(person.id), name: String(person.name ?? ''), via: Number(person.ref) }));

  return result;
}
