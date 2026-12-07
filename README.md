# Бот реферальной программы онлайн школы

Telegram-бот для регистрации участников, учёта приглашённых учеников и менеджеров, курсов, условий и финансовых начислений. Данные хранятся в SQLite на сервере.

## Требования

- Node.js 24 или новее (используется встроенный `node:sqlite`).
- Два Telegram bot token: для бота мажордомов и бота управления.
- Постоянный каталог для SQLite базы данных и права записи для пользователя сервиса.

## Быстрый запуск

```sh
cp .env.example .env
# заполните PARTNER_BOT_TOKEN и ADMIN_BOT_TOKEN в .env
npm run check
set -a; . ./.env; set +a
node bot.mjs
```

Не коммитьте `.env`. Не передавайте токены в сообщениях или логах. База содержит данные участников и должна оставаться на сервере; этот репозиторий содержит только код.

## Запуск на Linux сервере

Скопируйте проект на сервер, установите Node.js 24+, затем создайте системного пользователя и каталоги:

```sh
sudo useradd --system --home /opt/online-school-bot --shell /usr/sbin/nologin botrunner
sudo install -d -o botrunner -g botrunner /opt/online-school-bot /var/lib/online-school-bot
sudo install -o root -g root -m 600 /dev/null /etc/online-school-bot.env
sudo nano /etc/online-school-bot.env
```

В `/etc/online-school-bot.env` укажите `PARTNER_BOT_TOKEN`, `ADMIN_BOT_TOKEN` и `BOT_DB=/var/lib/online-school-bot/data.sqlite`. Установите файлы проекта в `/opt/online-school-bot`, назначьте их владельцем `botrunner`, затем установите пример службы:

```sh
sudo cp online-school-bot.service.example /etc/systemd/system/online-school-bot.service
sudo systemctl daemon-reload
sudo systemctl enable --now online-school-bot
sudo journalctl -u online-school-bot -f
```

При первом запуске бот управления сообщит одноразовый код владельца. Отправьте боту управления `/claim КОД` со своего Telegram аккаунта. Не публикуйте код. Перезапуск после первичной настройки не сбрасывает владельца, потому что он хранится в SQLite.

## Обновление

Остановите службу, обновите файлы кода, не удаляя `/var/lib/online-school-bot/data.sqlite`, затем запустите службу снова:

```sh
sudo systemctl stop online-school-bot
# обновите файлы приложения из репозитория
sudo systemctl start online-school-bot
```

Сделайте отдельную резервную копию SQLite перед обновлениями. Не выкладывайте резервные копии в GitHub.
