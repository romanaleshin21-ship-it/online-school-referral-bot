/**
 * lib/export.mjs — выгрузка выплат в CSV для Excel (раздел 3 контракта).
 *
 * Ноль зависимостей, ESM, работает с любым `db`:
 *   - обёрткой из lib/db.mjs (`{ db, get, all, run, exec, transaction }`),
 *   - либо с «сырым» DatabaseSync из node:sqlite (prepare().all()/get()/run()).
 *
 * Гарантии формата:
 *   - UTF-8 BOM (\uFEFF), CRLF, разделитель ';' — Excel/LibreOffice с русской локалью;
 *   - кавычки экранируются удвоением, поля с ';' / кавычкой / переводом строки берутся в кавычки;
 *   - защита от formula injection: значения, начинающиеся с '=', '+', '-', '@', '\t', '\r',
 *     получают префикс апострофа (до экранирования кавычек).
 *
 * Маскирование ПДн выполняется здесь же (свои реализации, без импорта из lib/db.mjs,
 * чтобы не было циклических зависимостей и модуль жил до готовности db.mjs):
 *   - телефон: '+7 999 123-45-67' → '+7 999 ***-**-67'  (видны код страны/оператора и 2 последние цифры);
 *   - реквизиты: '4276 1234 5678 9012' → '4276 **** **** 9012' (первые 4 и последние 4 цифры).
 *   Разделители (пробелы, дефисы, скобки) сохраняются.
 *
 * Курсор выгрузки:
 *   buildExport() только СОЗДАЁТ запись в exports (file = NULL, «сформировано»);
 *   markExported() выставляет file после успешной отправки файла — только он двигает курсор.
 *   Курсор режима 'since' — created_at последней УСПЕШНОЙ выгрузки (exports.file IS NOT NULL):
 *   в следующий файл попадают только выплаты с paid_at строго позже этого момента.
 *
 * Строка выгрузки = одно начисление-получатель (lead × partner):
 *   уровень 1 получает владелец заявки, уровень 2 — его пригласивший (people.ref).
 *   Начисления берутся из finance, суммы выплат и дата — из payouts (fallback: finance.paid_amount/paid_at).
 *   «база» — стоимость урока: из finance.base, если колонка есть в схеме (иначе пусто).
 */

export const COLUMNS = ['участник', 'имя', 'телефон', 'реквизиты', 'заявка', 'ученик', 'база', 'начислено20', 'начислено5', 'выплачено', 'дата_выплаты'];

export const MODES = ['full', 'month', 'since'];

export const DEFAULT_TZ = 'Europe/Moscow';

const FORMULA_START = /^[=+\-@\t\r]/;

// ---------------------------------------------------------------------------
// Адаптер БД
// ---------------------------------------------------------------------------

function adapt(db) {
  if (!db) throw new Error('Не передана база данных');
  const all = typeof db.all === 'function'
    ? (text, ...args) => db.all(text, ...args)
    : (text, ...args) => db.prepare(text).all(...args);
  const get = typeof db.get === 'function'
    ? (text, ...args) => db.get(text, ...args)
    : (text, ...args) => db.prepare(text).get(...args);
  const run = typeof db.run === 'function'
    ? (text, ...args) => db.run(text, ...args)
    : (text, ...args) => db.prepare(text).run(...args);
  return { all, get, run };
}

function tableExists(d, name) {
  try {
    return Boolean(d.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name));
  } catch {
    return false;
  }
}

function tableColumns(d, name) {
  if (!tableExists(d, name)) return new Set();
  try {
    return new Set(d.all('PRAGMA table_info(' + name + ')').map(row => row.name));
  } catch {
    return new Set();
  }
}

// ---------------------------------------------------------------------------
// Время и часовой пояс
// ---------------------------------------------------------------------------

/** Разбирает Date | ISO-строку | 'YYYY-MM-DD HH:MM:SS' (SQLite, UTC) | число мс. */
export function parseTime(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  if (typeof value === 'number') {
    const fromNumber = new Date(value);
    return Number.isNaN(fromNumber.getTime()) ? null : fromNumber;
  }
  const text = String(value).trim();
  if (!text) return null;
  const full = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3})\d*)?$/.exec(text);
  if (full) {
    const ms = full[7] ? Number(full[7].padEnd(3, '0')) : 0;
    return new Date(Date.UTC(Number(full[1]), Number(full[2]) - 1, Number(full[3]), Number(full[4]), Number(full[5]), Number(full[6] || 0), ms));
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return new Date(text + 'T00:00:00.000Z');
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

function normalizeNow(now) {
  const date = now === null || now === undefined ? new Date() : parseTime(now);
  if (!date) throw new Error('Некорректная дата выгрузки');
  return date;
}

/** Компоненты даты в заданной зоне (Intl.DateTimeFormat с timeZone). */
export function zonedParts(date, tz = DEFAULT_TZ) {
  const at = date instanceof Date ? date : parseTime(date);
  if (!at) throw new Error('Некорректная дата');
  let format;
  try {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    });
  } catch {
    throw new Error('Неизвестный часовой пояс: ' + tz);
  }
  const parts = {};
  for (const part of format.formatToParts(at)) if (part.type !== 'literal') parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second)
  };
}

/** Момент UTC, соответствующий «настенным» часам в зоне tz (без DST-ошибок: 2–3 итерации). */
function zonedToUtc({ year, month, day, hour = 0, minute = 0, second = 0 }, tz) {
  const wallTarget = Date.UTC(year, month - 1, day, hour, minute, second);
  let stamp = wallTarget;
  for (let i = 0; i < 4; i++) {
    const parts = zonedParts(new Date(stamp), tz);
    const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const offset = wall - stamp; // смещение зоны в этот момент
    const desired = wallTarget - offset; // тот же момент, но без смещения
    if (desired === stamp) break;
    stamp = desired;
  }
  return new Date(stamp);
}

/** Начало месяца, в который попадает now, по календарю зоны tz. */
export function monthStart(now, tz = DEFAULT_TZ) {
  const at = normalizeNow(now);
  const parts = zonedParts(at, tz);
  return zonedToUtc({ year: parts.year, month: parts.month, day: 1 }, tz);
}

const pad2 = value => String(value).padStart(2, '0');

/** 'DD.MM.YYYY HH:mm' в зоне tz. */
export function formatDateTime(value, tz = DEFAULT_TZ) {
  const at = value instanceof Date ? value : parseTime(value);
  if (!at) return '';
  const parts = zonedParts(at, tz);
  return pad2(parts.day) + '.' + pad2(parts.month) + '.' + parts.year + ' ' + pad2(parts.hour) + ':' + pad2(parts.minute);
}

/** Имя файла по контракту. */
export function exportFileName(mode, now = new Date(), tz = DEFAULT_TZ) {
  const at = normalizeNow(now);
  const parts = zonedParts(at, tz);
  const day = String(parts.year) + pad2(parts.month) + pad2(parts.day);
  if (mode === 'full') return 'payouts-full-' + day + '-' + pad2(parts.hour) + pad2(parts.minute) + '.csv';
  if (mode === 'month') return 'payouts-month-' + parts.year + '-' + pad2(parts.month) + '.csv';
  if (mode === 'since') return 'payouts-since-' + day + '.csv';
  throw new Error('Неизвестный режим выгрузки: ' + mode);
}

// ---------------------------------------------------------------------------
// Маскирование персональных данных
// ---------------------------------------------------------------------------

function maskDigits(value, keepStart, keepEnd) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (!text) return '';
  const total = (text.match(/\d/g) || []).length;
  if (total <= keepStart + keepEnd) return text; // маскировать нечего
  let seen = 0;
  let result = '';
  for (const char of text) {
    if (char >= '0' && char <= '9') {
      seen += 1;
      result += seen <= keepStart || seen > total - keepEnd ? char : '*';
    } else {
      result += char;
    }
  }
  return result;
}

/** '+7 999 123-45-67' → '+7 999 ***-**-67' (как в контракте, раздел 1). */
export function maskPhone(value) {
  return maskDigits(value, 4, 2);
}

/** '4276 1234 5678 9012' → '4276 **** **** 9012'. */
export function maskRequisites(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  // Короткие номера (например, расчётный счёт из 8 цифр) тоже нельзя светить целиком.
  if (digits.length > 0 && digits.length < 13) return maskDigits(value, 2, 2);
  return maskDigits(value, 4, 4);
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/** Одно поле CSV: защита от формул, удвоение кавычек, кавычки при необходимости. */
export function csvField(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? '1' : '0';
  let text = String(value);
  if (FORMULA_START.test(text)) text = "'" + text;
  if (/[;"\r\n\t]/.test(text) || text !== text.trim()) return '"' + text.replace(/"/g, '""') + '"';
  return text;
}

/** Заголовок + строки → CSV с BOM и CRLF. */
export function toCsv(rows) {
  const lines = [COLUMNS.join(';')];
  for (const row of rows) lines.push(row.map(csvField).join(';'));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------
// Сбор данных
// ---------------------------------------------------------------------------

const groupKey = (lead, partner) => String(Number(lead)) + ':' + String(Number(partner));

function newest(current, candidate) {
  if (!candidate) return current;
  if (!current) return candidate;
  return candidate.getTime() > current.getTime() ? candidate : current;
}

/**
 * Возвращает массив групп «заявка × получатель» с суммами начислений и выплат.
 * Терпим к неполной схеме: нет таблиц/колонок — просто нет данных.
 */
function loadGroups(d) {
  const people = new Map();
  if (tableExists(d, 'people')) for (const row of d.all('SELECT * FROM people')) people.set(Number(row.id), row);

  const leads = new Map();
  if (tableExists(d, 'leads')) for (const row of d.all('SELECT * FROM leads')) leads.set(Number(row.id), row);

  const financeRows = tableExists(d, 'finance') ? d.all('SELECT * FROM finance') : [];
  const payoutRows = tableExists(d, 'payouts') ? d.all('SELECT * FROM payouts') : [];
  const financeHasBase = tableColumns(d, 'finance').has('base');

  const payoutTotals = new Map();
  for (const row of payoutRows) {
    const key = groupKey(row.lead, row.partner);
    if (key.includes('null') || key.includes('NaN')) continue;
    const entry = payoutTotals.get(key) || { amount: 0, paidAt: null, rows: [] };
    const amount = Math.round(Number(row.amount) || 0);
    const at = parseTime(row.paid_at);
    entry.amount += amount;
    entry.paidAt = newest(entry.paidAt, at);
    entry.rows.push({ amount, at });
    payoutTotals.set(key, entry);
  }

  const groups = new Map();
  const ensure = (leadId, partnerId) => {
    const key = groupKey(leadId, partnerId);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        leadId: Number(leadId),
        partnerId: Number(partnerId),
        accrued20: null,
        accrued5: null,
        base: null,
        financeCreatedAt: null,
        financePaidAt: null,
        financePaid: 0,
        payoutAmount: undefined,
        payoutPaidAt: null,
        payoutRows: [],
        accrualRows: []
      };
      groups.set(key, group);
    }
    return group;
  };

  for (const row of financeRows) {
    const lead = leads.get(Number(row.lead));
    if (!lead) continue;
    const level = Number(row.level) || 1;
    const ownerId = Number(lead.partner);
    let partnerId = ownerId;
    if (level >= 2) {
      const owner = people.get(ownerId);
      partnerId = owner && owner.ref !== null && owner.ref !== undefined ? Number(owner.ref) : null;
      if (partnerId === null || !Number.isFinite(partnerId)) continue; // пригласившего нет — начисления нет
    }
    if (!Number.isFinite(partnerId)) continue;

    const group = ensure(Number(row.lead), partnerId);
    const amount = Math.round(Number(row.amount) || 0);
    if (level >= 2) group.accrued5 = (group.accrued5 || 0) + amount;
    else group.accrued20 = (group.accrued20 || 0) + amount;
    if (financeHasBase && row.base !== null && row.base !== undefined) {
      group.base = (group.base || 0) + Math.round(Number(row.base) || 0);
    }
    group.accrualRows.push({
      amount, level,
      base: financeHasBase && row.base != null ? Math.round(Number(row.base) || 0) : 0,
      at: parseTime(row.created_at),
    });
    group.financeCreatedAt = newest(group.financeCreatedAt, parseTime(row.created_at));
    group.financePaidAt = newest(group.financePaidAt, parseTime(row.paid_at));
    const paidAmount = Math.round(Number(row.paid_amount) || 0);
    if (paidAmount > 0) group.financePaid += paidAmount;
    else if (Number(row.paid) === 1) group.financePaid += amount;
  }

  for (const [key, entry] of payoutTotals) {
    let group = groups.get(key);
    if (!group) {
      const [leadId, partnerId] = key.split(':').map(Number);
      if (!leads.has(leadId) || !people.has(partnerId)) continue;
      group = ensure(leadId, partnerId);
    }
    group.payoutAmount = entry.amount;
    group.payoutPaidAt = entry.paidAt;
    group.payoutRows = entry.rows;
  }

  for (const group of groups.values()) {
    const lead = leads.get(group.leadId) || {};
    const partner = people.get(group.partnerId) || {};
    group.lead = lead;
    group.partner = partner;
    group.paid = group.payoutAmount !== undefined ? group.payoutAmount : group.financePaid;
    group.paidAt = group.payoutPaidAt || group.financePaidAt || null;
    group.leadCreatedAt = parseTime(lead.created_at);
    group.dates = [group.paidAt, group.financeCreatedAt, group.leadCreatedAt].filter(Boolean);
  }

  return [...groups.values()];
}

/** Реквизиты для выгрузки: карта + банк (маскированные), иначе старое поле payout. */
function requisitesColumn(person = {}) {
  const card = person.payout_card ? maskRequisites(person.payout_card) : '';
  const bank = person.payout_bank ? String(person.payout_bank) : '';
  if (card && bank) return card + ' / ' + bank;
  if (card) return card;
  if (bank) return bank;
  return maskRequisites(person.payout);
}

function groupToRow(group, tz) {
  return [
    group.partnerId,
    group.partner.name === undefined || group.partner.name === null ? '' : String(group.partner.name),
    maskPhone(group.partner.phone),
    requisitesColumn(group.partner),
    group.leadId,
    group.lead.name === undefined || group.lead.name === null ? '' : String(group.lead.name),
    group.base === null ? '' : group.base,
    group.accrued20 === null ? '' : group.accrued20,
    group.accrued5 === null ? '' : group.accrued5,
    group.paid,
    group.paidAt ? formatDateTime(group.paidAt, tz) : ''
  ];
}

// ---------------------------------------------------------------------------
// Курсор
// ---------------------------------------------------------------------------

/**
 * Курсор режима 'since': запись exports последней УСПЕШНОЙ выгрузки (file заполнен).
 * Неуспешная выгрузка курсор не двигает — её строки попадут в следующий файл.
 */
function resolveCursor(d, sinceExportId) {
  if (!tableExists(d, 'exports')) return null;
  let row = null;
  if (sinceExportId !== null && sinceExportId !== undefined) {
    row = d.get('SELECT * FROM exports WHERE id = ?', Number(sinceExportId));
    if (!row) throw new Error('Выгрузка №' + sinceExportId + ' не найдена');
  }
  if (!row || !row.file) {
    // явно переданная, но неотправленная выгрузка курсором не становится — берём последнюю успешную
    row = d.get("SELECT * FROM exports WHERE file IS NOT NULL AND file <> '' ORDER BY id DESC LIMIT 1");
  }
  if (!row || !row.file) return null;
  return { exportId: Number(row.id), time: parseTime(row.created_at) };
}

// ---------------------------------------------------------------------------
// Публичный API (раздел 3 контракта)
// ---------------------------------------------------------------------------

/**
 * Формирует CSV и создаёт запись в exports со статусом «сформировано» (file = NULL).
 * @returns {{ csv: string, fileName: string, rows: number, batchId: number|null, periodFrom: string|null, periodTo: string }}
 */
export function buildExport({ db, mode, now = new Date(), tz = DEFAULT_TZ, sinceExportId = null } = {}) {
  const d = adapt(db);
  if (!MODES.includes(mode)) throw new Error('Неизвестный режим выгрузки: ' + mode);
  const at = normalizeNow(now);
  const cursor = mode === 'since' ? resolveCursor(d, sinceExportId) : null;
  const from = mode === 'month' ? monthStart(at, tz) : mode === 'since' && cursor ? cursor.time : null;

  let selected = loadGroups(d).filter(group => {
    if (mode === 'full') return true;
    if (mode === 'month') {
      // Месяц определяется по любым известным датам записи; без дат вообще — только в полную выгрузку.
      // Месяц определяется датой заявки; если её нет — датой выплаты.
      // Дату начисления (finance.created_at) намеренно НЕ используем: иначе заявка
      // без даты просачивается в отчёт за период через строку начисления.
      const anchor = group.leadCreatedAt || group.paidAt;
      if (!anchor) return false;
      const t = anchor.getTime();
      return t >= from.getTime() && t <= at.getTime();
    }
    // since: только выплаченные и только новее курсора
    if (!(group.paid > 0)) return false;
    if (!cursor || !cursor.time) return true;
    return Boolean(group.paidAt) && group.paidAt.getTime() >= cursor.time.getTime();
  });

  // Для «с последней выгрузки» в файл попадает только та часть выплат,
  // которая произошла ПОСЛЕ курсора: иначе уже выгруженные суммы повторяются.
  if (mode === 'since' && cursor && cursor.time) {
    const limit = cursor.time.getTime();
    const after = row => Boolean(row.at) && row.at.getTime() > limit;
    for (const group of selected) {
      const freshPaid = (group.payoutRows || []).filter(row => row.at && row.at.getTime() >= limit);
      group.paid = freshPaid.reduce((sum, row) => sum + row.amount, 0);
      group.paidAt = freshPaid.reduce((newestAt, row) => newest(newestAt, row.at), null);

      // Начисления и база — тоже только дельта после курсора.
      const freshAccruals = (group.accrualRows || []).filter(after);
      const byLevel = (lvl) => freshAccruals.filter(r => (r.level >= 2 ? 2 : 1) === lvl);
      group.accrued20 = byLevel(1).reduce((sum, r) => sum + r.amount, 0) || null;
      group.accrued5 = byLevel(2).reduce((sum, r) => sum + r.amount, 0) || null;
      group.base = freshAccruals.reduce((sum, r) => sum + r.base, 0) || null;
    }
    selected = selected.filter(group => group.paid > 0 || group.accrued20 || group.accrued5);
  }

  selected.sort((a, b) => a.partnerId - b.partnerId || a.leadId - b.leadId);

  const csv = toCsv(selected.map(group => groupToRow(group, tz)));
  const periodFrom = from ? from.toISOString() : null;
  const periodTo = at.toISOString();
  const fileName = exportFileName(mode, at, tz);

  let batchId = null;
  if (tableExists(d, 'exports')) {
    const result = d.run(
      'INSERT INTO exports(kind, period_from, period_to, rows, file, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
      mode, periodFrom, periodTo, selected.length, at.toISOString()
    );
    const inserted = result && (result.lastInsertRowid !== undefined ? result.lastInsertRowid : result.lastID);
    batchId = inserted === undefined || inserted === null ? null : Number(inserted);
  }

  return { csv, fileName, rows: selected.length, batchId, periodFrom, periodTo };
}

/**
 * Отмечает выгрузку успешной ПОСЛЕ отправки файла — только здесь двигается курсор.
 * @returns {{ ok: true, batchId: number, file: string, rows: number, createdAt: string|null, exportedAt: string }}
 */
export function markExported({ db, batchId, file, now = new Date() } = {}) {
  const d = adapt(db);
  const id = Number(batchId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Не указана выгрузка');
  const name = typeof file === 'string' ? file.trim() : '';
  if (!name) throw new Error('Не указан файл выгрузки');
  const exportedAt = normalizeNow(now).toISOString();
  if (!tableExists(d, 'exports')) throw new Error('Выгрузка №' + id + ' не найдена');
  const result = d.run('UPDATE exports SET file = ? WHERE id = ?', name, id);
  if (!result || Number(result.changes) === 0) throw new Error('Выгрузка №' + id + ' не найдена');
  const row = d.get('SELECT * FROM exports WHERE id = ?', id) || {};
  return { ok: true, batchId: id, file: name, rows: Number(row.rows) || 0, createdAt: row.created_at || null, exportedAt };
}
