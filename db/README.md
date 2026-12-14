# База данных

SQLite, файл задаётся переменной `BOT_DB`. Схема — `db/schema.sql`, демо-база с тестовыми данными — `db/demo.sqlite`.
Миграции применяются при старте по `PRAGMA user_version` (сейчас **v5**).

## Таблицы

| Таблица | Назначение | Ключевые поля |
|---|---|---|
| `people` | участники | id (с 100), tg (UNIQUE), name, **ref** (кто пригласил), phone, payout_card, payout_bank, registered_at, created |
| `leads` | заявки учеников | id, **partner** (кто привёл), tg, name, username, comment (класс/предмет/время), status, created_at |
| `finance` | начисления | **id PK**, lead, **partner** (кому), amount, **base** (от какой суммы), **level** (1 = 20 %, 2 = 5 %), operation_key, paid, **paid_amount**, created_at, paid_at, verified_at |
| `payouts` | выплаты | id, lead, partner, amount, level, operation_key, paid_at |
| `exports` | история выгрузок | id, kind (full/month/since), period_from, period_to, rows, file, created_at |
| `logs` | журнал действий | id, ts, level, scope, tg, action, payload, error |
| `questions` | вопросы владельцу | id, partner, body, answer, created_at |
| `events` | события для карточки | id, partner, action, time |
| `settings` | настройки | key, value (`terms`, `owner_contact`, `student_link_enabled`, `offset:*`, `state_ts:*`) |
| `states` | диалоговые состояния | scope, tg, value, PK(scope, tg) |

## Индексы

```
uq_finance_operation   UNIQUE(lead, operation_key) WHERE operation_key <> ''   — идемпотентность урока
uq_payouts_operation   UNIQUE(lead, operation_key) WHERE operation_key <> ''   — идемпотентность выплаты
idx_finance_partner_paid(partner, paid, paid_at)   — баланс и «к выплате»
idx_finance_lead(lead)                              — начисления по заявке
idx_leads_partner(partner)                          — ученики участника
idx_people_ref(ref)                                 — структура приглашений
idx_logs_ts(ts)                                     — журнал по времени
idx_events_partner, idx_payouts_partner, idx_finance_paid — прочие выборки
```

## Как считаются деньги

| Уровень | Формула | Пример (урок 2 000 ₽) | Потолок |
|---|---|---|---|
| 1 | 20 % от стоимости урока | 400 ₽ | 2 000 ₽ за одного ученика |
| 2 | 5 % **от комиссии первого уровня** | 20 ₽ | фактически 100 ₽ с ученика |
| 3+ | не начисляется | — | — |

- `operation_key` = метка урока. Повторный `/credit` с той же меткой не создаёт дубль.
- Потолок применяется в `lib/finance.mjs`: остаток = `max(0, 2000 − уже начислено)`, при частичном доборе начисляется остаток.
- `paid_amount` — выплачено в рублях (раньше в исходной схеме был только флаг `paid` 0/1).

## Отличия от схемы исходного репозитория

| Было (repo, `4cfff8b`) | Стало (v5) |
|---|---|
| `finance(lead PK, amount, paid)` — одна строка на заявку | `finance(id PK, lead, partner, level, base, operation_key, paid_amount, …)` — строка на каждое начисление |
| нет реквизитов | `people.phone`, `payout_card`, `payout_bank`, `registered_at` |
| нет выплат и выгрузок | таблицы `payouts`, `exports`, `logs` |

Причина: на одну заявку нужны **две** строки начисления (400 ₽ участнику и 20 ₽ пригласившему) — старая схема с `lead PRIMARY KEY` физически этого не позволяет.

## Совместимость: старая база открывается

Проверено скриптом `scripts/compat-check.mjs` на настоящей схеме из репозитория:

- миграции проходят, `user_version` → 5;
- люди, заявки, события сохраняются;
- старая строка `finance(lead=1, amount=400, paid=1)` превращается в `partner=101, level=1, amount=400, paid_amount=400`;
- все 10 ключевых запросов бота на мигрированной базе работают.

Порядок переезда и риски — `docs/DATABASE-MIGRATION.md`.

## Что можно добавить дальше

1. `CHECK(level IN (1,2))` — требует пересборки таблицы в SQLite, отдельный шаг.
2. Мягкое удаление (`deleted_at`) вместо физического.
3. Версии условий (`terms_versions`) — сейчас условия лежат строкой в `settings.terms`.
4. `payouts.payout_id` — внешний идентификатор перевода для сверки с банком.
5. `leads.source` — канал привлечения (разбивка по способам).
