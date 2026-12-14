/**
 * Генератор карты бота: проходит все экраны через харнесс и выгружает
 * два документа — подробный (все тексты и кнопки) и простой (для людей).
 * Запуск: node scripts/gen_bot_map.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { openMenuSession } from '../test/menu-helpers.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

// Структура меню: хаб → дети (порядок как в боте)
const TREE = [
  ['Главное меню', 'menu', [
    ['💰 Финансы', 'hub_money', ['money', 'payouts_history']],
    ['👥 Ученики и команда', 'hub_people', ['students', 'refs', 'structure_my']],
    ['🔗 Пригласить', 'hub_invite', ['mylink', 'myref', 'invitations', 'cards']],
    ['📚 Обучение и материалы', 'hub_learn', ['guides', 'objections', 'week1', 'scripts_lib', 'courses', 'parents', 'teachers']],
    ['👤 Профиль', 'hub_profile', ['profile']],
    ['❓ Помощь и условия', 'hub_help', ['questions', 'terms', 'faq']],
  ]],
];

const EXTRA = ['invite:0', 'obj:0', 'faq:0', 'script:0', 'card:parent', 'g:0', 'gp:1', 'teacher:0', 'lesson:linear', 'pm:steps', 'pm:slides'];

const session = await openMenuSession();

await session.press('menu');

const screens = new Map();
async function shot(cb) {
  const reply = await session.press(cb);
  screens.set(cb, reply);
  return reply;
}

// проходим дерево
for (const [, rootCb, hubs] of TREE) {
  await shot(rootCb);
  for (const [, hubCb, children] of hubs) {
    await shot(hubCb);
    for (const child of children) await shot(child);
  }
}
for (const cb of EXTRA) await shot(cb);

const clean = text => String(text || '').replace(/<[^>]+>/g, '').replace(/\n{3,}/g, '\n\n').trim();
const btnLabel = b => b.text + (b.callback_data ? ` → \`${b.callback_data}\`` : b.url ? ` → URL` : b.copy_text ? ' → копировать' : '');

// ── подробная карта ─────────────────────────────────────────────────────────
let detailed = `# Карта бота — подробная (все экраны, тексты и кнопки)\n\n`;
detailed += `Сгенерировано из кода ${new Date().toLocaleString('ru-RU')}. Экранов: ${screens.size}.\n\n`;
for (const [rootTitle, rootCb, hubs] of TREE) {
  const root = screens.get(rootCb);
  detailed += `## ${rootTitle}\n\n**Текст:**\n\n\`\`\`\n${clean(root?.text)}\n\`\`\`\n\n`;
  detailed += `**Кнопки:** ${root?.cbs.map(c => `\`${c}\``).join(' · ')}\n\n`;
  for (const [hubTitle, hubCb, children] of hubs) {
    const hub = screens.get(hubCb);
    detailed += `### ${hubTitle}\n\n`;
    detailed += `**Текст:**\n\n\`\`\`\n${clean(hub?.text)}\n\`\`\`\n\n`;
    detailed += `**Кнопки:** ${(hub?.markup || []).map(row => row.map(btnLabel).join(' | ')).join('  ·  ')}\n\n`;
    for (const child of children) {
      const sc = screens.get(child);
      if (!sc) continue;
      const label = (hub?.buttons || []).find(b => b.callback_data === child)?.text || child;
      detailed += `#### ${label} (\`${child}\`)\n\n`;
      detailed += `\`\`\`\n${clean(sc.text).slice(0, 1200)}\n\`\`\`\n\n`;
      if (sc.markup?.length) {
        detailed += `Кнопки: ${sc.markup.map(row => row.map(btnLabel).join(' | ')).join('  ·  ')}\n\n`;
      }
    }
  }
}
detailed += `## Дополнительные экраны\n\n`;
for (const cb of EXTRA) {
  const sc = screens.get(cb);
  if (!sc) continue;
  detailed += `### \`${cb}\`\n\n\`\`\`\n${clean(sc.text).slice(0, 900)}\n\`\`\`\n\n`;
}
fs.writeFileSync(path.join(ROOT, 'docs/BOT-MAP-DETAILED.md'), detailed);

// ── простая карта для людей ────────────────────────────────────────────────
const SIMPLE = [
  ['💰 Финансы', 'Сколько начислено, что ждёт выплаты, история выплат и как всё считается'],
  ['👥 Ученики и команда', 'Мои ученики (заявки), кого я пригласил, моя структура'],
  ['🔗 Пригласить', 'Ссылка для учеников (главное), визитка, приглашение участника, 8 шаблонов'],
  ['📚 Обучение и материалы', '8 способов привлечь ученика, 8 ответов на возражения, план первой недели, скрипты, курсы, собрания'],
  ['👤 Профиль', 'Телефон, карта, банк, имя — вижу только я и владелец'],
  ['❓ Помощь и условия', 'Вопрос владельцу, условия программы, 10 частых вопросов'],
];
let simple = `# Карта бота — для людей\n\nTelegram-бот школы: участник привлекает учеников и получает комиссию.\n\n`;
simple += `## Путь ученика\n\n\`\`\`\nСсылка участника → бот → заявка (класс, предмет, время) → координатор пишет в Telegram\n→ бесплатный пробный урок 45–60 мин → решение заниматься\n\`\`\`\n\n`;
simple += `## Что видит участник\n\n| Раздел | Что внутри |\n|---|---|\n`;
for (const [title, desc] of SIMPLE) simple += `| **${title}** | ${desc} |\n`;
simple += `\n## Деньги\n\n| Кто | Сколько | Пример (урок 2 000 ₽) |\n|---|---|---|\n`;
simple += `| Участник, который привёл ученика | 20 % от урока, максимум 2 000 ₽ с ученика | 400 ₽ |\n`;
simple += `| Тот, кто пригласил этого участника | 5 % от его комиссии | 20 ₽ |\n`;
simple += `| Третий уровень | не начисляется | — |\n`;
simple += `\n## Что видит владелец (админ-бот)\n\n`;
simple += `| Раздел | Зачем |\n|---|---|\n`;
simple += `| Участники · Структура | кто зарегистрирован и кто кого привёл |\n`;
simple += `| Заявки · Начисления · Выплаты | ученики, комиссии и кому сколько платить |\n`;
simple += `| Итоги по людям | начислено / выплачено / к выплате по каждому |\n`;
simple += `| Вопросы · Выгрузка в Excel · Управление | обратная связь, файл для бухгалтерии, настройка условий |\n`;
simple += `\n## Три правила, которые нельзя нарушать\n\n1. Реквизиты видит только владелец — участникам показываются маской.\n2. Никаких обещаний баллов и поступления — только «пробный урок покажет».\n3. Выплаты вручную, после подтверждения проведённого урока.\n`;
fs.writeFileSync(path.join(ROOT, 'docs/BOT-MAP-SIMPLE.md'), simple);

console.log('экранов собрано:', screens.size);
console.log('файлы: docs/BOT-MAP-DETAILED.md, docs/BOT-MAP-SIMPLE.md');
await session.close();
