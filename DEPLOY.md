# Запуск бота онлайн-школы на сервере

Инструкция для продакшена: `@tutorschool_partner_bot` (участники) + `@tutorschool_referral_admin_bot` (владелец).

## 1. Требования

- Node.js 22+ (на хосте проверено 22.20; в `engines` указано ≥24 — `node:sqlite` работает с предупреждением)
- Свободное место под SQLite и логи
- Два РАЗНЫХ токена BotFather (бот участников и бот владельца)

## 2. Переменные окружения

```
PARTNER_BOT_TOKEN=...      # бот участников
ADMIN_BOT_TOKEN=...        # бот владельца
OWNER_TELEGRAM_ID=...      # Telegram ID владельца — он видит админку
BOT_DB=/var/lib/online-school-bot/data.sqlite
BOT_LOG_FILE=/var/lib/online-school-bot/bot.log
```

Файл держать с правами `600`, владелец — сервисный пользователь. **Не коммитить.**

## 3. Установка

```sh
sudo useradd --system --home /opt/online-school-bot --shell /usr/sbin/nologin botrunner
sudo install -d -o botrunner -g botrunner /opt/online-school-bot /var/lib/online-school-bot
sudo rsync -a --exclude data.sqlite --exclude .env ./ /opt/online-school-bot/
sudo install -o root -g root -m 600 /dev/null /etc/online-school-bot.env
sudo nano /etc/online-school-bot.env       # переменные из п.2
```

## 4. systemd

```ini
# /etc/systemd/system/online-school-bot.service
[Unit]
Description=Online school referral bot
After=network-online.target

[Service]
Type=simple
User=botrunner
WorkingDirectory=/opt/online-school-bot
EnvironmentFile=/etc/online-school-bot.env
ExecStart=/usr/bin/env node bot.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now online-school-bot
journalctl -u online-school-bot -f
```

## 5. Проверка после запуска

1. `node bot.mjs --self-test` → все проверки проходят
2. `/start` в боте участников → приветствие и кнопка «Зарегистрироваться»
3. Регистрация до конца → присвоен номер ≥100
4. В админ-боте `/start` → меню владельца (Участники, Структура, Заявки…)
5. Ученик по ссылке `?start=lead_N` → заявка принимается, координатору приходит уведомление

## 6. Бэкап базы

SQLite работает в WAL: копировать нужно **три файла** — `data.sqlite`, `data.sqlite-wal`, `data.sqlite-shm`.
Проще — через `sqlite3 .backup`, он делает консистентный снимок:

```sh
# /etc/cron.daily/online-school-backup
#!/bin/sh
set -e
DEST=/var/backups/online-school
mkdir -p "$DEST"
sqlite3 /var/lib/online-school-bot/data.sqlite ".backup '$DEST/data-$(date +%F).sqlite'"
find "$DEST" -name 'data-*.sqlite' -mtime +14 -delete
```

## 7. Обновление

```sh
sudo rsync -a --exclude data.sqlite --exclude .env ./ /opt/online-school-bot/
sudo systemctl restart online-school-bot
```

Миграции применяются автоматически при старте (`PRAGMA user_version`), данные не теряются — проверено на копии живой базы.

## 8. Что делать, если

| Симптом | Причина | Решение |
|---|---|---|
| Бот молчит | неверный токен или нет сети | `journalctl -u online-school-bot -n 50`, проверить `getMe` |
| «Нужны два разных токена» | одинаковые токены в env | взять второй токен у BotFather |
| В админке пусто | `OWNER_TELEGRAM_ID` не совпадает с вашим | указать свой ID или использовать `/claim <код>` |
| Кнопки не работают | старая версия кода | перезапустить сервис после обновления |
