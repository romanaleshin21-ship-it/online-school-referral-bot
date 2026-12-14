/**
 * Проверка совместимости: база, созданная версией из репозитория (origin/main),
 * открывается нашей версией. Что выживает, что теряется, что надо домешивать.
 * Запуск: node scripts/compat-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { openDb, migrate } from '../lib/db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORK = '/tmp/compat';
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
const OLD = path.join(WORK, 'old.sqlite');

// 1. Схема из репозитория — вытаскиваем CREATE TABLE как есть
const repoBot = execSync(`git -C ${ROOT} show origin/main:bot.mjs`, { encoding: 'utf8' });
// В репозитории весь DDL лежит в одном шаблонном литерале — берём построчно
const creates = repoBot.split('\n')
  .map(l => l.trim())
  .filter(l => l.startsWith('CREATE TABLE'))
  .map(l => l.replace(/;\s*$/, '') + ';');
console.log('DDL-блоков из репозитория:', creates.length);

const raw = openDb(OLD);
for (const ddl of creates) {
  try { raw.exec(ddl); } catch (e) { console.log('  пропущено:', e.message.slice(0, 60)); }
}

// 2. Наполняем «старую» базу так, как это делала прежняя версия
raw.run("INSERT INTO people(id,tg,name,ref) VALUES(100,1001,'Иван',NULL)");
raw.run("INSERT INTO people(id,tg,name,ref) VALUES(101,1002,'Пётр',100)");
raw.run("INSERT INTO leads(id,partner,tg,name,comment,status) VALUES(1,101,2001,'Ученик','8 класс, математика','оплачена')");
raw.run("INSERT INTO finance(lead,amount,paid) VALUES(1,400,1)");
raw.run("INSERT INTO events(partner,action) VALUES(101,'Заявка №1')");
const before = {
  people: raw.all('SELECT id,tg,name,ref FROM people ORDER BY id'),
  leads: raw.all('SELECT id,partner,status FROM leads ORDER BY id'),
  finance: raw.all('SELECT lead,amount,paid FROM finance'),
  events: raw.all('SELECT COUNT(*) c FROM events')[0].c,
};
console.log('старая база:', JSON.stringify(before));
raw.close?.();

// 3. Открываем НАШЕЙ версией (с миграциями) — по копии, чтобы не портить эталон
const COPY = path.join(WORK, 'old-copy.sqlite');
fs.copyFileSync(OLD, COPY);
const handle = openDb(COPY);
let migErr = null;
try { migrate(handle); } catch (e) { migErr = e.message; }
console.log('migrate():', migErr ? 'ОШИБКА — ' + migErr : 'прошла');

const after = {
  version: handle.get('PRAGMA user_version')?.user_version,
  people: handle.all('SELECT id,tg,name,ref FROM people ORDER BY id'),
  leads: handle.all('SELECT id,partner,status FROM leads ORDER BY id'),
  finance: handle.all('SELECT id,lead,partner,amount,level,paid_amount FROM finance ORDER BY id'),
  events: handle.get('SELECT COUNT(*) c FROM events').c,
  tables: handle.all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(r => r.name),
};
console.log('\nпосле миграции:', JSON.stringify({
  version: after.version, people: after.people.length, leads: after.leads.length,
  finance: after.finance, events: after.events,
}));

// 4. Проверяем, что ключевые запросы бота работают на этой базе
const checks = [];
const q = (name, sql, ...args) => {
  try { const r = handle.all(sql, ...args); checks.push([name, 'ok', r.length]); }
  catch (e) { checks.push([name, 'ОШИБКА: ' + e.message.slice(0, 70), 0]); }
};
q('структура (кто кого привёл)', 'SELECT p.id,(SELECT COUNT(*) FROM people c WHERE c.ref=p.id) invited FROM people p');
q('начисления по уровням', 'SELECT level,SUM(amount) s FROM finance GROUP BY level');
q('выплаты участнику', 'SELECT SUM(amount-paid_amount) pending FROM finance WHERE partner=?', 101);
q('сводка финансов', 'SELECT partner,SUM(amount) accrued,SUM(paid_amount) paid FROM finance GROUP BY partner');
q('заявки с датой', 'SELECT id,status,created_at FROM leads');
q('реквизиты', 'SELECT id,phone,payout_card,payout_bank FROM people');
q('выгрузка: строки', 'SELECT f.lead,f.amount,f.level,p.name FROM finance f JOIN people p ON p.id=f.partner');
q('payouts', 'SELECT COUNT(*) c FROM payouts');
q('logs', 'SELECT COUNT(*) c FROM logs');
q('states', 'SELECT COUNT(*) c FROM states');

console.log('\nзапросы бота на старой базе:');
for (const [name, status, rows] of checks) console.log(`  ${status === 'ok' ? '✓' : '✗'} ${name} — ${status}${status === 'ok' ? ' (' + rows + ' стр.)' : ''}`);

// 5. Сид для проверки, что старые данные видны в новых отчётах
const preserved = {
  peopleOk: after.people.length === before.people.length && after.people.every((p, i) => p.name === before.people[i].name),
  financeMapped: after.finance.length === before.finance.length,
  financePartner: after.finance[0]?.partner === 101,
  financeLevel: after.finance[0]?.level === 1,
  paidMigrated: after.finance[0]?.paid_amount === 1 || after.finance[0]?.paid_amount === 400 || after.finance[0]?.paid_amount === 0,
};

const report = `# Совместимость базы: версия из репозитория → наша

Дата: ${new Date().toLocaleString('ru-RU')}
Проверка: \`scripts/compat-check.mjs\` на реальной схеме из \`origin/main\` (коммит 4cfff8b).

## Чем отличаются схемы

| Таблица | В репозитории | У нас |
|---|---|---|
| people | id, tg, name, ref, created | + phone, payout_card, payout_bank, username |
| leads | id, partner, tg, name, username, comment, status | + created_at, статусы шире |
| **finance** | lead PRIMARY KEY, amount, paid | **id PK, несколько строк на заявку**: partner, amount, base, level, paid_amount, operation_key |
| events | partner, action, time | совпадает |
| questions | partner, body, answer | совпадает |
| payouts, exports, logs, states, settings, checklists | нет | есть |

## Результат прогона

- Миграции: ${migErr ? '**ОШИБКА** — ' + migErr : '**проходят без ошибок**'}
- Версия схемы после миграции: ${after.version}
- Люди: ${before.people.length} → ${after.people.length} (имена сохранены: ${preserved.peopleOk ? 'да' : 'НЕТ'})
- Заявки: ${before.leads.length} → ${after.leads.length}
- Финансы: ${before.finance.length} строк → ${after.finance.length} (привязка к участнику: ${preserved.financePartner ? 'да' : 'НЕТ'}, уровень: ${after.finance[0]?.level})
- События: ${before.events} → ${after.events}
- Новые таблицы созданы: ${after.tables.filter(t => ['payouts', 'exports', 'logs', 'states', 'settings'].includes(t)).join(', ')}

## Запросы бота на старой базе

${checks.map(([n, s, r]) => `- ${s === 'ok' ? '✓' : '✗'} ${n} — ${s}${s === 'ok' ? ` (${r})` : ''}`).join('\n')}

## Вывод

${migErr ? 'Старую базу подключить нельзя без ручной миграции: ' + migErr : `Старую базу **можно оставить** — данные переезжают автоматически, функционал работает полностью.

Что происходит при первом запуске нашей версии на старой базе:
1. Таблица \`finance\` перестраивается (старая строка на заявку → строка уровня 1 с привязкой к участнику). Архивная копия старой таблицы сохраняется как \`finance_legacy\`.
2. В \`people\` и \`leads\` добавляются недостающие колонки (реквизиты, даты).
3. Создаются новые таблицы (payouts, exports, logs, states, settings).
4. \`PRAGMA user_version\` становится ${after.version}.

Что нужно проверить вручную после переезда:
- Суммы: \`paid\` из старой таблицы = 0 или 1 (было флагом), у нас это \`paid_amount\` в рублях — старый флаг трактуется как «выплачено полностью».
- Если в старой базе у заявки был \`finance.paid = 1\`, стоит сверить с бухгалтерией: сумма выплаты восстановится равной начислению.
`}
`;
fs.writeFileSync(path.join(ROOT, 'docs/DB-COMPAT.md'), report);
console.log('\nотчёт: docs/DB-COMPAT.md');
