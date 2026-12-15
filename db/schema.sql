-- Схема БД бота онлайн-школы (SQLite), версия 5
-- Сгенерировано из lib/db.mjs (миграции v1..v5)

CREATE TABLE events(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, action TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE exports(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, period_from TEXT, period_to TEXT, rows INTEGER, file TEXT, created_at TEXT);

CREATE TABLE finance(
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
          , base INTEGER, verified_at TEXT);

CREATE TABLE leads(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people NOT NULL, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, username TEXT, comment TEXT NOT NULL, status TEXT DEFAULT 'новая', created_at TEXT);

CREATE TABLE logs(id INTEGER PRIMARY KEY, ts TEXT DEFAULT CURRENT_TIMESTAMP, level TEXT, scope TEXT, tg INTEGER, action TEXT, payload TEXT, error TEXT);

CREATE TABLE payouts(id INTEGER PRIMARY KEY, lead INTEGER, partner INTEGER, amount INTEGER NOT NULL, level INTEGER NOT NULL DEFAULT 1, operation_key TEXT, paid_at TEXT);

CREATE TABLE people(id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, ref INTEGER REFERENCES people, created TEXT DEFAULT CURRENT_TIMESTAMP, phone TEXT, payout TEXT, registered_at TEXT, payout_card TEXT, payout_bank TEXT);

CREATE TABLE questions(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, body TEXT, answer TEXT, created_at TEXT);

CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE states(scope TEXT, tg INTEGER, value TEXT, PRIMARY KEY(scope,tg));

CREATE INDEX idx_events_partner ON events(partner);

CREATE INDEX idx_finance_lead ON finance(lead);

CREATE INDEX idx_finance_paid ON finance(paid);

CREATE INDEX idx_finance_partner_paid ON finance(partner, paid, paid_at);

CREATE INDEX idx_leads_partner ON leads(partner);

CREATE INDEX idx_logs_ts ON logs(ts);

CREATE INDEX idx_payouts_partner ON payouts(partner);

CREATE INDEX idx_people_ref ON people(ref);

CREATE UNIQUE INDEX uq_finance_operation ON finance(lead, operation_key) WHERE operation_key IS NOT NULL;

CREATE UNIQUE INDEX uq_payouts_operation ON payouts(lead, operation_key) WHERE operation_key IS NOT NULL;

