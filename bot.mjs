import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { faq, checklist, scripts, businessCards } from './content-faq.mjs';
import { guides, extraGuides, objections, businessCard, invitations, lessons, programTerms, teachers, teacherIntro, parentMeetings, presentation } from './content.mjs';
const allGuides=[...guides,...extraGuides];
import { openDb, migrate, makeLogger } from './lib/db.mjs';
import { accrueLesson, payoutLead, financeSummary, referralTree } from './lib/finance.mjs';
import { buildExport, markExported } from './lib/export.mjs';
import { buildXlsx, csvToRows } from './lib/xlsx.mjs';

const DB_PATH = process.env.BOT_DB || (process.argv.includes('--self-test') || process.argv.includes('--owner-code') ? ':memory:' : fileURLToPath(new URL('./data.sqlite', import.meta.url)));
const { db, get, all, run, exec, transaction } = openDb(DB_PATH);
migrate(db);


// Локальный «мини-Телеграм» для многопользовательских прогонов: TELEGRAM_API_BASE=http://127.0.0.1:8899
const API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/,'');
const log = makeLogger({ db, file: process.env.BOT_LOG_FILE || (DB_PATH === ':memory:' ? null : DB_PATH + '.log') });
const setting = key => get('SELECT value FROM settings WHERE key=?',key)?.value;
const save = (key,value) => run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key,String(value));

// Условия лежат в settings.terms и переживают обновления кода. Если там старый текст
// с потолком второго уровня 2 000 ₽ (фактически максимум 100 ₽) — заменяем на актуальный.
try {
  const storedTerms=(get("SELECT value FROM settings WHERE key='terms'")||{}).value || '';
  // Противоречие: «потолок второго уровня 2 000 ₽» при фактическом максимуме 100 ₽.
  const looksStale=/Потолок второго уровня\s*[—-]\s*2\s?000/i.test(storedTerms);
  if (looksStale) save('terms', programTerms);
} catch { /* таблицы может ещё не быть на пустой базе — не мешаем старту */ }

if (setting('terms_version') !== 'lesson-commission-20pct-cap-2000-v1') {
  save('terms',programTerms);
  save('terms_version','lesson-commission-20pct-cap-2000-v1');
}
const person = id => get('SELECT * FROM people WHERE id=?',id);
const action = (p,value) => run('INSERT INTO events(partner,action) VALUES(?,?)',p,value);
// Показываем не больше maxRows строк и честно пишем, сколько скрыто:
// иначе Telegram-лимит 4000 знаков обрывал список на полуслове.
const limits = (rows, maxRows = 20) => {
  const list = Array.isArray(rows) ? rows : [String(rows)];
  const shown = list.slice(0, maxRows);
  const rest = list.length - shown.length;
  return (shown.join('\n') || 'Пока пусто.') + (rest > 0 ? '\n…и ещё ' + rest : '');
};
const guidePageSize = 5;
const courses = {
  ege: ['ЕГЭ','Подготовка к ЕГЭ по выбранному предмету.'],
  oge: ['ОГЭ','Подготовка к ОГЭ по выбранному предмету.'],
  olymp: ['Олимпиады','Подготовка к олимпиадам по выбранному направлению.']
};
const statuses = {new:'новая',contact:'в работе',paid:'оплачена',closed:'закрыта',refund:'возврат'};
let publicName;
const tokens = {partner:process.env.PARTNER_BOT_TOKEN,admin:process.env.ADMIN_BOT_TOKEN};
async function api(scope,method,body={}) {
  let response;
  try {
    response = await fetch(API_BASE+'/bot'+tokens[scope]+'/'+method,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      signal:AbortSignal.timeout(45000)
    });
  } catch { throw Error('Telegram недоступен'); }
  const data = await response.json();
  if (!data.ok) { log.log({level:'error',scope,action:method,error:'Telegram '+data.error_code+' '+(data.description||'')}); throw Error(method+' — Telegram '+data.error_code); }
  return data.result;
}
const button = (text,callback_data) => ({text,callback_data});
async function sendDocument(scope,chatId,fileName,content,caption='',mime='text/csv') {
  const boundary='----hermes'+Date.now();
  const head='--'+boundary+'\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n'+chatId+
    '\r\n--'+boundary+'\r\nContent-Disposition: form-data; name="caption"\r\n\r\n'+caption+
    '\r\n--'+boundary+'\r\nContent-Disposition: form-data; name="document"; filename="'+fileName+'"\r\nContent-Type: '+mime+'\r\n\r\n';
  const tail='\r\n--'+boundary+'--\r\n';
  const payload=Buffer.isBuffer(content)?content:Buffer.from(String(content),'utf8');
  const body=Buffer.concat([Buffer.from(head,'utf8'),payload,Buffer.from(tail,'utf8')]);
  const response=await fetch(API_BASE+'/bot'+tokens[scope]+'/sendDocument',{
    method:'POST',headers:{'Content-Type':'multipart/form-data; boundary='+boundary},body,signal:AbortSignal.timeout(60000)
  });
  const data=await response.json();
  if (!data.ok) { log.log({level:'error',scope,action:'sendDocument',error:'Telegram '+data.error_code+' '+(data.description||'')}); throw Error('sendDocument — Telegram '+data.error_code); }
  return data.result;
}
async function sendVideoNote(scope,chatId,filePath,caption='') {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const boundary='----hermesvn'+Date.now();
  const head='--'+boundary+'\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n'+chatId+'\r\n';
  const tail='\r\n--'+boundary+'--\r\n';
  const body=Buffer.concat([
    Buffer.from(head,'utf8'),
    Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="video_note"; filename="circle.mp4"\r\nContent-Type: video/mp4\r\n\r\n','utf8'),
    fs.readFileSync(filePath),
    Buffer.from(tail,'utf8'),
  ]);
  const response=await fetch(API_BASE+'/bot'+tokens[scope]+'/sendVideoNote',{
    method:'POST',headers:{'Content-Type':'multipart/form-data; boundary='+boundary},body,
    signal:AbortSignal.timeout(120000)
  });
  const data=await response.json();
  if (!data.ok) { log.log({level:'warn',scope,action:'sendVideoNote',error:'Telegram '+data.error_code+' '+(data.description||'')}); return null; }
  return data.result;
}
// Кружок-приветствие: показываем один раз на самом первом /start.
const ASSETS = new URL('./assets/', import.meta.url).pathname;
const WELCOME_CIRCLE = process.env.WELCOME_CIRCLE || ASSETS + 'welcome-circle.mp4';
const PRESENTATION_PDF = process.env.PRESENTATION_PDF || ASSETS + 'roditelskoe-sobranie.pdf';
const PRESENTATION_PPTX = process.env.PRESENTATION_PPTX || ASSETS + 'roditelskoe-sobranie.pptx';
const back = [button('← Назад','menu')];
function send(scope,id,message,rows=[],extra={}) {
  // Страховка: Telegram отвечает 400 «expected an Array of InlineKeyboardButton»,
  // если строка клавиатуры оказалась объектом. Чиним на лету и пишем в лог.
  const safeRows = rows.map(row => {
    if (Array.isArray(row)) return row.filter(Boolean);
    log.log({ level: 'warn', scope, action: 'keyboard_row_wrapped', row: typeof row });
    return [row].filter(Boolean);
  });
  return api(scope,'sendMessage',{chat_id:id,text:message.slice(0,4000),...(safeRows.length?{reply_markup:{inline_keyboard:safeRows}}:{}),...extra});
}
async function notifyParticipant(tg,message) {
  try { await api('partner','sendMessage',{chat_id:tg,text:String(message).slice(0,900)}); }
  catch (error) { log.log({level:'warn',scope:'partner',tg,action:'notify_participant',error:error.message}); }
}
const htmlEscape = v => String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function presentationHtml(ownerName) {
  const slides=presentation.slides.map(([title,body],i)=>'<section class="slide"><div class="num">'+(i+1)+' / '+presentation.slides.length+'</div><h2>'+htmlEscape(title)+'</h2><p>'+htmlEscape(body)+'</p></section>').join('');
  return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>'+htmlEscape(presentation.title)+'</title>'+
    '<style>body{margin:0;font:16px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e5edf7}'+
    '.slide{min-height:100vh;display:flex;flex-direction:column;justify-content:center;padding:8vh 10vw;box-sizing:border-box;border-bottom:1px solid #1e293b}'+
    '.num{color:#10b981;font-size:14px;letter-spacing:.1em;text-transform:uppercase}h2{font-size:34px;margin:.3em 0 .6em}p{font-size:20px;max-width:60ch;color:#cbd5e1}'+
    '.handout{padding:6vh 10vw;background:#111827}.handout h2{color:#a855f7}</style></head><body>'+slides+
    '<section class="slide handout"><h2>Чек-лист для родителей</h2><p>'+htmlEscape(presentation.handout)+'</p></section>'+
    '<script>document.addEventListener("keydown",e=>{const s=[...document.querySelectorAll(".slide")];const i=s.findIndex(x=>x.getBoundingClientRect().top>-50);if(e.key==="ArrowRight"&&s[i+1])s[i+1].scrollIntoView({behavior:"smooth"});if(e.key==="ArrowLeft"&&s[i-1])s[i-1].scrollIntoView({behavior:"smooth"});});</script>'+
    '</body></html>';
}
const copyButtons = (text,link) => {
  const rows=[];
  if (text.length<=250) rows.push({text:'📋 Скопировать текст',copy_text:{text}});
  if (link && link.length<=250) rows.push({text:'🔗 Скопировать ссылку',copy_text:{text:link}});
  return rows;
};
const owner = () => Number(setting('owner') || process.env.OWNER_TELEGRAM_ID || 0);
async function notify(message, rows) {
  if (owner()) await send('admin',owner(),message,rows||[]).catch(e=>{ log.log({level:'warn',scope:'admin',action:'notify_failed',error:e.message}); console.warn(e.message); });
}
const STATE_TTL_MINUTES = 30;
function state(scope,id,value) {
  const tsKey='state_ts:'+scope+':'+id;
  if (value === undefined) {
    const row=get('SELECT value FROM states WHERE scope=? AND tg=?',scope,id);
    if (!row) return undefined;
    const saved=Number(setting(tsKey)||0);
    if (saved && Date.now()-saved > STATE_TTL_MINUTES*60000) {  // брошенный диалог не должен ломать следующий ввод
      run('DELETE FROM states WHERE scope=? AND tg=?',scope,id);
      save(tsKey,'0');
      return undefined;
    }
    return row.value;
  }
  if (!value) { save(tsKey,'0'); return run('DELETE FROM states WHERE scope=? AND tg=?',scope,id); }
  save(tsKey,String(Date.now()));
  return run('INSERT INTO states VALUES (?,?,?) ON CONFLICT(scope,tg) DO UPDATE SET value=excluded.value',scope,id,value);
}
const link = (p,type) => 'https://t.me/'+publicName+'?start='+type+'_'+p;
// Главная воронка — ученики: ссылка включена по умолчанию, флаг остаётся для отключения.
const studentLinkEnabled = () => setting('student_link_enabled') !== '0';
// Кому передаём найденного ученика (клиента). Задаётся владельцем через /studentcontact.
const studentContact = () => (setting('student_contact') || 'EssentialRepet').replace(/^@/, '');
const studentContactLink = () => 'https://t.me/' + studentContact();
const leadLink = p => studentLinkEnabled() ? link(p.id,'lead') : null;
function register(user,ref,extra={}) {
  const result=run('INSERT INTO people(tg,name,ref,registered_at) VALUES(?,?,?,?) ON CONFLICT(tg) DO NOTHING',user.id,user.first_name,ref,new Date().toISOString());
  const fields=Object.entries(extra).filter(([key,value]) => value && ['phone','payout_card','payout_bank'].includes(key));
  for (const [key,value] of fields) run('UPDATE people SET '+key+'=? WHERE tg=?',value,user.id);
  return result;
}
const cleanPhone = v => { const d=String(v).replace(/[^\d+]/g,''); return /^\+?\d{10,15}$/.test(d) ? d : null; };
const cleanCard = v => { const d=String(v).replace(/[^\d]/g,''); return /^\d{16,19}$/.test(d) ? d : null; };
const cleanBank = v => { const t=String(v).trim().replace(/[:\n\r]/g,' ').replace(/\s+/g,' ').slice(0,120); return t.length>=3 ? t : null; };
const mask = v => !v ? '' : String(v).replace(/\d(?=\d{4})/g,'•');
function partnerMenu(s,p) {
  return s('Участник №'+p.id+'\n\n🎯 Ссылка для учеников (основное): '+(leadLink(p)||'отключена')+'\n🤝 Приглашение для участников (дополнительно): '+link(p.id,'ref'),[
    [button('💰 Финансы','hub_money'),button('👥 Ученики и команда','hub_people')],
    [button('🔗 Пригласить','hub_invite'),button('📚 Обучение и материалы','hub_learn')],
    [button('👤 Профиль','hub_profile'),button('❓ Помощь и условия','hub_help')]
  ]);
}
async function partner(user,txt,cb) {
  const id=user.id, s=(t,r)=>send('partner',id,t,r), p=get('SELECT * FROM people WHERE tg=?',id);
  let current=state('partner',id);
  // Нажатие кнопки выходит из текстового режима (иначе следующий текст уйдёт не туда:
  // «Изменить карту» → «Финансы» → любой текст сохранялся как карта).
  // Хабы главного меню (hub_*) — такая же навигация, как «menu», поэтому состояние сбрасывают.
  const KEEPS_STATE=/^(prof:|reg_|edit|ask$|skip:|ref:|lead:|cancel|join|menu|d:|e:)/;
  if (cb && current && !KEEPS_STATE.test(cb)) { state('partner',id,''); current=''; }
  if (process.env.DEBUG_STATE) console.log('DBG state for',id,'=',JSON.stringify(current));
  const start=/^\/start(?: (\S+))?$/.exec(txt);
  if (start) {
    state('partner',id,'');
    const lead=/^lead_(\d+)$/.exec(start[1]||'');
    if (start[1] && /^lead_/.test(start[1]) && !lead) return s('Ссылка на заявку повреждена — в ней нет номера участника. Попросите прислать ссылку заново или зарегистрируйтесь сами.',[[button('Зарегистрироваться','join')]]);
    if (lead && person(Number(lead[1]))) {
      if (p?.id===Number(lead[1])) return s('Это твоя ссылка для учеников.',[back]);
      if (get('SELECT id FROM leads WHERE tg=?',id)) {
        const l=get('SELECT id,status FROM leads WHERE tg=? ORDER BY id DESC LIMIT 1',id);
        return s('Ваша заявка №'+l.id+' уже зарегистрирована — статус: '+l.status+'.\n\nКоординатор свяжется с вами в Telegram в течение рабочего дня.',
          [[button('Узнать статус','lead_status'),button('Задать вопрос','ask')]]);
      }
      state('partner',id,'lead:'+lead[1]);
      return s('Оставьте заявку на подбор репетитора: напишите класс, экзамен, предмет и удобное время. Отправляя сообщение, вы соглашаетесь передать эти данные координатору EDUCATION TRAFFIC, чтобы он связался с вами в Telegram, уточнил цену и помог записаться на бесплатный пробный урок.',[[button('Отмена','cancel')]]);
    }
    if (p) return partnerMenu(s,p);
    // Первый запуск без параметров: сначала кружок-приветствие, потом обычный текст.
    const seen=setting('welcome_shown:'+id);
    if (!start[1] && !seen) {
      save('welcome_shown:'+id,'1');
      await sendVideoNote('partner',id,WELCOME_CIRCLE);
    }
    const ref=/^ref_(\d+)$/.exec(start[1]||'');
    const inviter=ref&&person(Number(ref[1]));
    if (ref && !inviter) return s('Ссылка приглашения устарела: такого участника больше нет. Зарегистрируйся без пригласившего — выбери «Пришёл сам».',[[button('Зарегистрироваться','join')]]);
    if (ref) save('invite_ref:'+id,String(Number(ref[1])));
    if (inviter) {
      state('partner',id,'reg_phone:'+inviter.id);
      action(inviter.id,'Переход по ссылке');
      await notify('По ссылке №'+inviter.id+' пришёл новый участник: '+user.first_name+(user.username?' · @'+user.username:'')+' · Telegram ID '+id).catch(()=>{});
      return s('Привет, '+user.first_name+'! Тебя пригласил участник №'+inviter.id+' '+inviter.name+'.\n\nЗарегистрируемся за минуту. Пришли свой телефон для связи — например +7 999 123-45-67.',[[button('Отмена','cancel')]]);
    }
    return s('Партнёрская программа EDUCATION TRAFFIC по подбору репетиторов для ЕГЭ, ОГЭ, школьных предметов и олимпиад.',[[button('Зарегистрироваться','join')]]);
  }
  if (cb==='cancel') {
    state('partner',id,'');
    return p?partnerMenu(s,p):s('Действие отменено. Начать заново — /start.',[[button('Зарегистрироваться','join')]]);
  }
  if (current?.startsWith('lead:') && txt && !cb && !txt.startsWith('/')) {
    const ref=Number(current.split(':')[1]);
    // Заявка-пустышка («1», «тест») не должна уходить координатору: просим детали.
    const letters=(txt.match(/[а-яёa-z]/gi)||[]).length;
    const digits=(txt.match(/\d/g)||[]).length;
    if (txt.trim().length < 12 || letters < 3) {
      return s('Чтобы координатор понял задачу, добавьте детали одним сообщением: класс ребёнка, предмет и удобное время.\n\nНапример: «8 класс, математика, будни после 18:00».',[[button('Отмена','cancel')]]);
    }
    const result=run('INSERT INTO leads(partner,tg,name,username,comment,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(tg) DO NOTHING',ref,id,user.first_name,user.username||null,txt.slice(0,1000),new Date().toISOString());
    state('partner',id,'');
    if (result.changes) {
      action(ref,'Заявка №'+result.lastInsertRowid);
      await notifyParticipant(id,'Заявка №'+result.lastInsertRowid+' принята. Координатор свяжется с вами в Telegram, уточнит стоимость и время пробного урока.');
      await notify('Новая заявка №'+result.lastInsertRowid+' от участника №'+ref+'\n'+user.first_name+(user.username?' · @'+user.username:'')+' · Telegram ID '+id+'\n'+txt.slice(0,1000),
        [[button('Открыть заявку','leadview:'+result.lastInsertRowid),button('Написать ученику','leadwrite:'+result.lastInsertRowid)]]);
    }
    return s('Спасибо! Заявка №'+result.lastInsertRowid+' зарегистрирована.\n\nЧто дальше: координатор @'+studentContact()+' (https://t.me/'+studentContact()+') напишет вам в Telegram в течение рабочего дня, уточнит стоимость и время и запишет на бесплатный пробный урок 45–60 минут.',[[button('Узнать статус','lead_status')]]);
  }
  if (!p) {
    // Ученик, который уже оставил заявку, не должен попадать в тупик — показываем её статус.
    const myLead=get('SELECT id,status,created_at FROM leads WHERE tg=? ORDER BY id DESC LIMIT 1',id);
    const inReg=(current||'').startsWith('reg_');
    if (myLead && !cb && !inReg) {
      return s('Ваша заявка №'+myLead.id+' — статус: '+myLead.status+'.\n\nКоординатор EDUCATION TRAFFIC свяжется с вами в Telegram: уточнит стоимость, время и запишет на бесплатный пробный урок.',[
        [button('Задать вопрос','ask')],
        [button('Узнать статус','lead_status')]
      ]);
    }
    const cancel=[[button('Отмена','cancel')]];
    // старт цепочки: пригласивший уже известен (из ссылки) или спрашиваем позже
    if (cb?.startsWith('join') || cb==='reg_start') {
      const remembered=Number(setting('invite_ref:'+id)||0)||null;
      const ref=cb.startsWith('join:')?(Number(cb.split(':')[1])||null):remembered;
      state('partner',id,'reg_phone:'+(ref||0));
      return s('Пришли свой телефон для связи — например +7 999 123-45-67. Это нужно, чтобы координатор мог связаться по заявке.\n\nОтправляя данные, ты соглашаешься на их обработку для выплат и связи по программе; реквизиты видит только владелец проекта.',cancel);
    }
    if (current?.startsWith('reg_phone:')) {
      const inviter=Number(current.split(':')[1])||0;
      if (cb==='skip:phone') { state('partner',id,'reg_card:'+inviter); return s('Телефон пропущен. Пришли номер карты для выплат — 16–19 цифр.',cancel); }
      if (cb==='skip:card') { state('partner',id,'reg_bank:'+inviter); return s('Карта пропущена. Напиши, на какой банк переводить — например Сбербанк.',cancel); }
      if (cb==='skip:bank') { state('partner',id,'reg_ref:'+inviter); return s('Банк пропущен. Кто тебя пригласил? Введи номер участника или выбери «Пришёл сам».',[[button('Пришёл сам','ref:none')],...cancel]); }
      const phone=cleanPhone(txt||'');
      if (!phone) return s('Не понял номер. Пришли телефон цифрами, например +7 999 123-45-67.',[...cancel,[button('Пропустить','skip:phone')]]);
      state('partner',id,'reg_card:'+inviter+':'+phone);
      return s('Телефон сохранён. Пришли номер карты для выплат — 16–19 цифр.',[...cancel]);
    }
    if (current?.startsWith('reg_card:')) {
      const [,inv,phone]=current.split(':');
      if (cb==='skip:card') { state('partner',id,'reg_bank:'+inv+':'+(phone||'')); return s('Карта пропущена. Напиши, на какой банк переводить — например Сбербанк.',cancel); }
      const card=cleanCard(txt||'');
      if (!card) return s('Не понял номер карты. Пришли 16–19 цифр без пробелов. Можно пропустить и указать позже в «Профиле».',[...cancel,[button('Пропустить','skip:card')]]);
      state('partner',id,'reg_bank:'+inv+':'+(phone||'')+':'+card);
      return s('Карта сохранена. Напиши, на какой банк переводить — например Сбербанк.',[...cancel,[button('Пропустить','skip:bank')]]);
    }
    if (current?.startsWith('reg_bank:')) {
      const [,inv,phone,card]=current.split(':');
      if (cb==='skip:bank') {
        state('partner',id,'reg_ref:'+inv+':'+(phone||'')+':'+(card||'')+':');
        if (Number(inv)>0) return partner(user,'','ref:'+Number(inv));
        return s('Банк пропущен. Кто тебя пригласил? Введи номер участника или выбери «Пришёл сам».',[[button('Пришёл сам','ref:none')],...cancel]);
      }
      const bank=cleanBank(txt||'');
      if (!bank) return s('Напиши название банка текстом — например Сбербанк или Т-Банк.',[...cancel]);
      const nextRef=Number(inv)>0?String(Number(inv)):'';
      state('partner',id,'reg_ref:'+nextRef+':'+(phone||'')+':'+(card||'')+':'+bank);
      if (nextRef) return partner(user,'','ref:'+nextRef);  // пригласивший из ссылки — регистрируем сразу
      return s('Данные для выплат сохранены. Кто тебя пригласил? Введи номер участника или выбери «Пришёл сам».',[[button('Пришёл сам','ref:none')],...cancel]);
    }
    if (current?.startsWith('reg_ref:')) {
      const [,inv,phone,card,bank]=current.split(':');
      const input=(cb?.startsWith('ref:')?cb.slice(4):(txt||'').trim()).replace(/^ref:/,'');
      let ref=null;
      if (input==='none') ref=null;
      else {
        const num=/^\d{3,12}$/.test(input)?Number(input):0;
        if (!num) return s('Не понял номер. Введи номер участника или выбери «Пришёл сам».',[[button('Пришёл сам','ref:none')],...cancel]);
        if (!person(num)) return s('Такого номера нет. Введи другой или выбери «Пришёл сам».',[[button('Пришёл сам','ref:none')],...cancel]);
        ref=num;
      }
      const result=register(user,ref,{phone,payout_card:card,payout_bank:bank});
      const newPartner=get('SELECT * FROM people WHERE tg=?',id);
      state('partner',id,'');
      if (result.changes) {
        action(newPartner.id,'Регистрация');
        await notify('Новый участник №'+newPartner.id+' — '+newPartner.name+'\n'+(ref?'Пригласил №'+ref:'Пришёл самостоятельно')+'\nТелефон: '+(phone?phone.replace(/\d(?=\d{2})/g,'*'):'—')+'\nКарта: '+(card?card.replace(/\d(?=\d{4})/g,'*'):'—')+'\nБанк: '+(bank||'—')+'\nПолные реквизиты — в карточке участника.');
      }
      const human=(phone||card||bank)?'Данные для выплат сохранены. ':'';
      await s(human+'Готово! Твой номер — №'+newPartner.id+'.\n\nС чего начать: возьми ссылку для учеников и отправь её первому знакомому.');
      // сразу показываем меню с подсказкой, чтобы не оставлять в тупике
      return partnerMenu(s,newPartner);
    }
    const leadNow=get('SELECT id,status FROM leads WHERE tg=? ORDER BY id DESC LIMIT 1',id);
    if (leadNow) return s('По вашему Telegram есть заявка №'+leadNow.id+' — статус: '+leadNow.status+'.\n\nЗадать вопрос или узнать статус можно здесь.',[[button('Узнать статус','lead_status'),button('Задать вопрос','ask')]]);
    return s('Сначала зарегистрируйся.',[[button('Зарегистрироваться','join')]]);
  }
  if (current==='question' && txt && !cb && !txt.startsWith('/')) {
    const result=run('INSERT INTO questions(partner,body) VALUES(?,?)',p.id,txt.slice(0,1000));
    state('partner',id,'');
    action(p.id,'Задал вопрос №'+result.lastInsertRowid);
    await notify('Вопрос №'+result.lastInsertRowid+' от №'+p.id+'\n'+txt.slice(0,1000));
    return s('Вопрос отправлен.',[back]);
  }
  if (cb) action(p.id,({
    money:'Финансы',people:'Ученики и участники',students:'Список учеников',refs:'Список участников',
    questions:'Вопросы',ask:'Открыл форму вопроса',terms:'Условия',guides:'Обучение',courses:'Курсы',teachers:'Преподаватели',menu:'Главное меню'
  })[cb] || (cb.startsWith('g:')? 'Гайд: '+(guides[Number(cb.slice(2))]?.[0]||'') : cb.startsWith('c:') ? 'Курс: '+(courses[cb.slice(2)]?.[0]||'') : cb));
  if (cb==='ask') {
    state('partner',id,'question');
    return s('Напиши вопрос одним сообщением.',[[button('Отмена','cancel')]]);
  }
  if (cb==='menu') state('partner',id,'');
  if (cb==='money') {
    const summary=financeSummary({db,partnerId:p.id});
    const items=all('SELECT * FROM finance WHERE partner=? ORDER BY id DESC LIMIT 25',p.id);
    const hint='Как считается: 20% от стоимости проведённого и оплаченного урока, максимум 2 000 ₽ с одного ученика. Второй уровень — 5% от комиссии приглашённого участника. Выплаты — вручную на карту, после подтверждения уроков.';
    return s('Начислено всего: '+summary.accrued+' ₽\nОжидает выплаты: '+summary.pending+' ₽\nВыплачено: '+summary.paid+' ₽\n\nПоследние начисления\n'+limits(items.map(x=>'Заявка №'+x.lead+' · '+(x.level===2?'второй уровень':'20%')+' · '+x.amount+' ₽ · выплачено '+x.paid_amount+' ₽'))+'\n\n'+hint,[[button('📜 История выплат','payouts_history')],back]);
  }
  if (cb==='mylink') {
    const url=leadLink(p);
    if (!url) return s('Ссылка для учеников сейчас отключена владельцем.',[[button('Профиль','profile')],back]);
    const text='Здравствуйте! Я помогаю подобрать репетитора под цель ребёнка. Пробный урок 45–60 минут: разбор одного слабого места и честная обратная связь. Записаться можно здесь: '+url;
    const cardText=businessCard.student.replace(/\{name\}/g,p.name).replace(/\{link\}/g,url);
    return send('partner',id,'🎯 Твоя ссылка для учеников\n\n<code>'+htmlEscape(url)+'</code>\n\n👤 Найденного ученика передавай координатору: @'+studentContact()+'\n'+studentContactLink()+'\n\nГотовое сообщение — скопируй и отправь:\n\n<code>'+htmlEscape(text)+'</code>\n\n📇 Визитка (для пересылки):\n\n<code>'+htmlEscape(cardText)+'</code>',[
      ...(copyButtons(text)||[]).map(b=>[b]),
      ...(text.length>250?[[{text:'📋 Скопировать готовое сообщение',copy_text:{text:text.slice(0,250)}}]]:[]),
      ...(copyButtons(cardText)||[]).map(b=>[b]),
      [button('Профиль','profile')],back
    ],{parse_mode:'HTML'});
  }
  if (cb==='myref') {
    const url=link(p.id,'ref');
    return s('🤝 Приглашение для участников (дополнительный доход)\n\n'+url+'\n\nКак считается: ученик твоего приглашённого платит за урок 2 000 ₽ → он получает 400 ₽ (20%) → тебе 20 ₽ (5% от его комиссии).\n\nЭто надбавка сверху: основной доход — ученики.',[[button('Профиль','profile')],back]);
  }
  if (cb==='profile') return s('👤 Профиль участника №'+p.id+'\n\nИмя: '+p.name+'\nTelegram ID: '+p.tg+'\nТелефон: '+(p.phone||'не указан')+'\nКарта: '+(p.payout_card||'не указана')+'\nБанк: '+(p.payout_bank||'не указан')+'\n\nЭти данные видишь только ты и владелец проекта.',[
    [button('Изменить телефон','prof:phone'),button('Изменить карту','prof:card')],
    [button('Изменить банк','prof:bank'),button('Изменить имя','prof:name')],back
  ]);
  if (/^prof:(phone|card|bank|name)$/.test(cb||'')) {
    state('partner',id,'prof:'+cb.slice(5));
    const hint={phone:'Телефон в формате +7 999 123-45-67',card:'Номер карты, 16–19 цифр',bank:'Название банка, например Сбербанк',name:'Имя и фамилия — как показывать в списках'}[cb.slice(5)];
    return s('Пришли новое значение. '+hint,[[button('Отмена','cancel')]]);
  }
  if (current?.startsWith('prof:') && txt && !cb) {
    const field=current.split(':')[1];
    const value=field==='phone'?cleanPhone(txt):field==='card'?cleanCard(txt):field==='bank'?cleanBank(txt):(String(txt||'').trim().slice(0,80)||null);
    if (!value) { state('partner',id,''); return s('Не похоже на корректное значение — данные не изменены.',[[button('Профиль','profile')],back]); }
    const column={phone:'phone',card:'payout_card',bank:'payout_bank',name:'name'}[field];
    run('UPDATE people SET '+column+'=? WHERE id=?',value,p.id);
    state('partner',id,'');
    action(p.id,'Обновил '+field);
    return s('Сохранено.',[[button('Профиль','profile')],back]);
  }
  if (cb==='people') return s('Кого показать?',[[button('Ученики','students'),button('Участники','refs')],back]);
  if (cb==='faq') return s('❓ Частые вопросы\n\nВыбери вопрос:',[
    ...faq.map(([q],i)=>[button(q.slice(0,60),'faq:'+i)]),back
  ]);
  if (/^faq:\d+$/.test(cb||'')) {
    const [q,a]=faq[Number(cb.slice(4))]||[];
    if (!q) return s('Вопрос не найден.',[[button('К вопросам','faq')],back]);
    return s('❓ '+q+'\n\n'+a,[[button('К вопросам','faq')],back]);
  }
  if (cb==='week1') return s('📅 План первой недели\n\n'+checklist.map(x=>'День '+x.day+' — '+x.task+'\nИтог: '+x.result).join('\n\n'),[[button('8 способов','guides')],back]);
  if (cb==='scripts_lib') return s('✍️ Скрипты первого контакта\n\nВыбери, куда писать:',[
    ...scripts.map((item,i)=>[button(String(item.title||item.audience).slice(0,60),'script:'+i)]),back
  ]);
  if (/^script:\d+$/.test(cb||'')) {
    const item=scripts[Number(cb.slice(7))];
    if (!item) return s('Скрипт не найден.',[[button('К скриптам','scripts_lib')],back]);
    const url=leadLink(p)||'';
    const text=String(item.text||'').replace(/\{link\}/g,url).replace(/\{name\}/g,p.name);
    return send('partner',id,'✍️ '+(item.title||item.audience)+'\n\n<code>'+htmlEscape(text)+'</code>\n\nНажми на текст или кнопку ниже, чтобы скопировать.',[
      ...(copyButtons(text)||[]).map(b=>[b]),
      [button('К скриптам','scripts_lib')],back
    ],{parse_mode:'HTML'});
  }
  if (cb==='cards') {
    const keys=Object.keys(businessCards);
    const names={student:'Ученику',parent:'Родителю',teacher:'Репетитору',blogger:'Блогеру'};
    return s('📇 Визитки для 4 аудиторий\n\nВыбери, кому отправляешь:',[
      ...keys.map(k=>[button(names[k]||k,'card:'+k)]),back
    ]);
  }
  if (/^card:\w+$/.test(cb||'')) {
    const key=cb.slice(5);
    const raw=businessCards[key];
    if (!raw) return s('Визитка не найдена.',[[button('К визиткам','cards')],back]);
    const url=leadLink(p)||'';
    const text=String(raw).replace(/\{link\}/g,url).replace(/\{name\}/g,p.name);
    return send('partner',id,'📇 Визитка\n\n<code>'+htmlEscape(text)+'</code>',[
      ...(copyButtons(text)||[]).map(b=>[b]),
      [button('К визиткам','cards')],back
    ],{parse_mode:'HTML'});
  }
  if (cb==='structure_my') {
    const tree=referralTree({db,partnerId:p.id,depth:2});
    const first=tree.level1.map(x=>'№'+x.id+' · '+x.name).join('\n')||'—';
    const second=tree.level2.map(x=>'№'+x.id+' · '+x.name+' · через №'+x.via).join('\n')||'—';
    const l1ids=tree.level1.map(x=>x.id);
    const studentsMine=all('SELECT id,status,partner FROM leads WHERE partner=? ORDER BY id DESC LIMIT 20',p.id);
    const studentsInvited=l1ids.length?all('SELECT id,status,partner FROM leads WHERE partner IN ('+l1ids.map(()=>'?').join(',')+') ORDER BY id DESC LIMIT 20',...l1ids):[];
    const students=[...studentsMine,...studentsInvited];
    return s('🧩 Моя структура\n\nУченики ('+students.length+')\n'+(students.map(x=>'Заявка №'+x.id+' · '+x.status).join('\n')||'—')+'\n\nПриглашённые участники ('+tree.level1.length+')\n'+first+'\n\nИх приглашённые ('+tree.level2.length+')\n'+second,[[button('Ученики и команда','hub_people')],back]);
  }
  if (cb==='payouts_history') {
    const rows=all('SELECT * FROM payouts WHERE partner=? ORDER BY id DESC LIMIT 30',p.id);
    if (!rows.length) return s('Выплат пока не было. Здесь появятся дата, сумма и номер заявки.',[[button('Финансы','money')],back]);
    const body=rows.map(x=>'• '+(x.paid_at||'').slice(0,10)+' · '+x.amount+' ₽ · заявка №'+x.lead+' · '+(x.level===2?'5% за участника':'20% за ученика')).join('\n');
    const total=rows.reduce((sum,x)=>sum+x.amount,0);
    return s('📜 История выплат (последние 30)\n\n'+body+'\n\nИтого показано: '+total+' ₽',[[button('Финансы','money')],back]);
  }
  if (cb==='lead_status') {
    const mine=all('SELECT id,status,created_at FROM leads WHERE tg=? ORDER BY id DESC LIMIT 5',id);
    if (!mine.length) return s('Заявок по вашему Telegram не найдено.',[[button('Оставить заявку','join')]]);
    const lines=mine.map(x=>'Заявка №'+x.id+' · '+x.status+(x.created_at?' · '+String(x.created_at).slice(0,10):''));
    return s('Ваши заявки\n\n'+lines.join('\n'),[[button('Задать вопрос','ask')]]);
  }
  if (cb==='students') return s(limits(all('SELECT id,status FROM leads WHERE partner=? ORDER BY id DESC LIMIT 40',p.id).map(x=>'Заявка №'+x.id+' · '+x.status)),[back]);
  if (cb==='refs') {
    const tree=referralTree({db,partnerId:p.id,depth:2});
    const first=tree.level1.map(x=>'№'+x.id+' · '+x.name).join('\n')||'—';
    const second=tree.level2.map(x=>'№'+x.id+' · '+x.name+' · через №'+x.via).join('\n')||'—';
    return s('Первый уровень ('+tree.level1.length+')\n'+first+'\n\nВторой уровень ('+tree.level2.length+')\n'+second+'\n\nЗа второй уровень начисляется 5% от комиссии приглашённого участника.',[back]);
  }
  if (cb==='questions') {
    const username=setting('owner_contact')||setting('owner_username');
    const contact=username?'https://t.me/'+username:owner()?'tg://user?id='+owner():null;
    return s('По всем вопросам пиши владельцу проекта в Telegram.'+(username?'\n@'+username:'')+'\n\nИли задай вопрос прямо здесь — он придёт владельцу.',[
      ...(contact?[[{text:'Написать владельцу',url:contact}]]:[]),
      [button('Задать вопрос здесь','ask')],back
    ]);
  }
  if (cb==='menu') return partnerMenu(s,p);
  if (cb==='hub_money') return s('💰 Финансы\n\nНачисления, выплаты и как всё считается.',[[button('Сводка и начисления','money')],[button('📜 История выплат','payouts_history')],back]);
  if (cb==='hub_people') return s('👥 Ученики и команда\n\nТвои ученики и участники, которых ты пригласил.',[[button('Мои ученики','students'),button('Приглашённые участники','refs')],[button('Моя структура','structure_my')],back]);
  if (cb==='hub_invite') return s('🔗 Пригласить\n\nСсылка для учеников — основной поток. Приглашение участников — дополнительный.',[[button('🎯 Ссылка для учеников','mylink')],[button('🤝 Приглашение участника','myref')],[button('Готовые шаблоны','invitations')],[button('Визитки для 4 аудиторий','cards')],back]);
  if (cb==='hub_learn') return s('📚 Обучение и материалы\n\nСпособы привлечения, ответы на возражения, уроки, собрания и преподаватели.',[[button('8 способов привлечения','guides'),button('💬 Возражения','objections')],[button('План первой недели','week1'),button('Скрипты первого контакта','scripts_lib')],[button('Курсы','courses'),button('Родительские собрания','parents')],[button('Преподаватели','teachers')],back]);
  if (cb==='hub_profile') return s('👤 Профиль\n\nДанные для связи и выплат видишь только ты и владелец.',[[button('Мои данные и реквизиты','profile')],back]);
  if (cb==='hub_help') return s('❓ Помощь и условия\n\nВопросы владельцу, условия программы и частые вопросы по деньгам.',[[button('Задать вопрос','questions'),button('Условия программы','terms')],[button('Частые вопросы','faq')],back]);
  if (cb==='terms' || /^terms:\d+$/.test(cb||'')) {
    const stored=(setting('terms')||'').trim();
    // Устаревший текст в базе (например, старый потолок второго уровня) не должен вводить в заблуждение.
    const stale=/второй уровень/i.test(stored) && !/5 % от его комиссии|5% от его комиссии/i.test(stored);
    // Условия длинные (~3000 знаков) — режем на страницы по ~1400 знаков по границе строки.
    const parts=(stale||!stored?programTerms:stored).split('\n');
    const pages=[]; let acc='';
    for (const line of parts) {
      if ((acc+line).length>1400 && acc) { pages.push(acc.trim()); acc=''; }
      acc+=line+'\n';
    }
    if (acc.trim()) pages.push(acc.trim());
    const page=Math.max(0,Number((/^terms:(\d+)$/.exec(cb||'')||[])[1]||0));
    const nav=[];
    if (page>0) nav.push(button('← Назад','terms:'+(page-1)));
    if (page+1<pages.length) nav.push(button('Дальше →','terms:'+(page+1)));
    const head=pages.length>1?'Условия программы · '+(page+1)+' из '+pages.length+'\n\n':'';
    return s(head+(pages[page]||''),[...(nav.length?[nav]:[]),back]);
  }
  if (cb==='guides' || /^gp:\d+$/.test(cb||'')) {
    const page=cb==='guides'?0:Number(cb.slice(3));
    const first=page*guidePageSize;
    const nav=[];
    if (page>0) nav.push(button('← Назад','gp:'+(page-1)));
    if (first+guidePageSize<allGuides.length) nav.push(button('Дальше →','gp:'+(page+1)));
    return s('Выбери способ привлечения · '+(page+1)+'/'+Math.ceil(allGuides.length/guidePageSize),[
      [button('💬 Возражения клиентов','objections')],
      ...allGuides.slice(first,first+guidePageSize).map(([title],i)=>[button((first+i+1)+'. '+title,'g:'+(first+i))]),
      ...(nav.length?[nav]:[]),back
    ]);
  }
  if (cb?.startsWith('g:') && allGuides[Number(cb.slice(2))]) {
    const [title,body]=allGuides[Number(cb.slice(2))];
    return s(title+'\n\n'+body+(leadLink(p)?'\n\nТвоя ссылка для учеников\n'+leadLink(p):''),[[button('К списку способов','gp:'+Math.floor(Number(cb.slice(2))/guidePageSize))],back]);
  }
  if (cb==='objections' || /^obj:\d+$/.test(cb||'')) {
    const page=Math.max(0,Number((/^obj:(\d+)$/.exec(cb||'')||[])[1]||0));
    const [name,answer,next]=objections[page]||[];
    if (!name) return s('Возражения закончились.',[[button('К способам','guides')],back]);
    const nav=[[button('← Пред','obj:'+Math.max(0,page-1)),button('→ След','obj:'+Math.min(objections.length-1,page+1))]];
    return s('💬 «'+name+'»\n\nЧто ответить\n'+answer+'\n\nСледующий шаг\n'+next+'\n\n('+(page+1)+' из '+objections.length+')',[...nav,[button('К способам','guides')],back]);
  }
  if (cb==='teachers') return s(teacherIntro+'\n\nВыбери преподавателя:',[
    ...teachers.map(([key,name])=>[button(name,'teacher:'+key)]),back
  ]);
  if (cb?.startsWith('teacher:')) {
    const teacher=teachers.find(([key])=>key===cb.slice(8));
    if (!teacher) return s('Такого преподавателя нет в списке.',[[button('К преподавателям','teachers')],back]);
    const [,name,subjects,experience]=teacher;
    return s('🎓 '+name+'\n\n📚 '+subjects+'\n\n✨ '+experience+'\n\nРезультаты приведены по данным команды и не гарантируют конкретный балл. Чтобы обсудить запрос, укажи класс, экзамен, предмет и удобное время. Координатор EDUCATION TRAFFIC поможет уточнить цену и записаться на бесплатный пробный урок.',[[button('Задать вопрос','ask')],[button('К преподавателям','teachers')],back]);
  }
  if (cb==='invitations') return s('Выбери шаблон — текст можно скопировать одним касанием. Пиши только тем, кому это актуально; для публикации в группе сначала получи разрешение администратора.',[
    ...invitations.map(([title],i)=>[button(title,'invite:'+i)]),back
  ]);
  if (/^invite:\d+$/.test(cb||'')) {
    const index=Number(cb.slice(7));
    const invitation=invitations[index];
    if (invitation) {
      const body=invitation[1]+(invitation[2]===false||!leadLink(p)?'':'\n'+leadLink(p));
      const copy=copyButtons(body,leadLink(p));
      return send('partner',id,'📋 Шаблон: '+invitation[0]+'\n\n<code>'+htmlEscape(body)+'</code>\n\nНажми на текст, чтобы скопировать.',[
        ...(copy.length?[copy]:[]),
        [button('Все приглашения','invitations')],back
      ],{parse_mode:'HTML'});
    }
  }
  if (cb==='parents') return s('🎤 '+parentMeetings.title+'\n\n'+parentMeetings.intro,[
    [button('Инструкция: как договориться','pm:steps')],
    [button('Презентация (5 слайдов)','pm:slides'),button('Чек-лист родителям','pm:handout')],
    [button('📄 Презентация PDF','pm:pdf'),button('📊 Презентация PPTX','pm:pptx')],
    back
  ]);
  if (cb==='pm:steps') return s('🎤 '+parentMeetings.title+' — инструкция\n\n'+parentMeetings.steps.map((t,i)=>(i+1)+'. '+t).join('\n\n')+'\n\nПравила\n'+parentMeetings.rules.map(r=>'• '+r).join('\n'),[[button('К презентации','pm:slides')],back]);
  if (cb==='pm:pdf' || cb==='pm:pptx') {
    const isPdf=cb==='pm:pdf';
    const file=isPdf?PRESENTATION_PDF:PRESENTATION_PPTX;
    if (!fs.existsSync(file)) return s('Файл презентации пока не загружен на сервер.',[[button('К собраниям','parents')],back]);
    try {
      await sendDocument('partner',id,isPdf?'roditelskoe-sobranie.pdf':'roditelskoe-sobranie.pptx',
        fs.readFileSync(file),
        isPdf?'Презентация для родительского собрания (PDF)':'Презентация для родительского собрания (PowerPoint)',
        isPdf?'application/pdf':'application/vnd.openxmlformats-officedocument.presentationml.presentation');
      return s('Файл отправлен выше. Покажи его на собрании с проектора.',[[button('К собраниям','parents')],back]);
    } catch (error) {
      log.log({level:'error',scope:'partner',tg:id,action:'presentation_'+cb,error:error.message});
      return s('Не удалось отправить файл: '+error.message,[[button('К собраниям','parents')],back]);
    }
  }
  if (cb==='pm:file') {
    try {
      await sendDocument('partner',id,'roditelskoe-sobranie.html',presentationHtml(p.name),'Презентация для родительского собрания — открой в браузере, листай стрелками','text/html');
      return s('Файл отправлен выше. Открой его в браузере (телефон или компьютер) и листай стрелками или свайпом.',[[button('К собраниям','parents')],back]);
    } catch (error) {
      log.log({level:'error',scope:'partner',tg:id,action:'presentation_file',error:error.message});
      return s('Не удалось отправить файл: '+error.message,[[button('К собраниям','parents')],back]);
    }
  }
  if (cb==='pm:handout') return s('📋 '+presentation.handout,[[button('К презентации','pm:slides')],back]);
  if (cb==='pm:slides') return s('📊 '+presentation.title+'\n\nВыбери слайд:',[
    ...presentation.slides.map(([title],i)=>[button((i+1)+'. '+title.replace(/^Слайд \d+\. /,''),'pm:slide:'+i)]),
    [button('📥 Скачать презентацию файлом','pm:file')],back
  ]);
  if (/^pm:slide:\d+$/.test(cb||'')) {
    const [title,body]=presentation.slides[Number(cb.slice(9))]||[];
    if (!title) return s('Слайд не найден.',[[button('К слайдам','pm:slides')],back]);
    return s(title+'\n\n'+body,[[button('К слайдам','pm:slides')],back]);
  }
  if (cb==='courses') return s('Выбери урок.',[
    ...Object.entries(lessons).map(([k,[title]])=>[button(title,'lesson:'+k)]),
    [button('Программы школы','school_courses')],back
  ]);
  if (/^lesson:(linear|students)$/.test(cb||'')) {
    const [title,body,url]=lessons[cb.slice(7)];
    return s(title+'\n\n'+body,[[{text:'Смотреть урок',url}],[button('Все уроки','courses')],back]);
  }
  if (cb==='school_courses') return s('Выбери направление.',[...Object.entries(courses).map(([k,[title]])=>[button(title,'c:'+k)]),[button('Все уроки','courses')],back]);
  if (cb?.startsWith('c:') && courses[cb.slice(2)]) {
    const k=cb.slice(2);
    return s(courses[k][0]+'\n\n'+(setting('course:'+k)||courses[k][1])+(leadLink(p)?'\n\nСсылка для заявок: '+leadLink(p):''),[[button('Программы школы','school_courses')],back]);
  }
  return partnerMenu(s,p);
}
const adminNav=[[button('Участники','list'),button('Структура','structure')],[button('Заявки','leads'),button('Начисления','accruals')],[button('Выплаты','payments'),button('Итоги по людям','perpartner')],[button('Вопросы','openq'),button('Выгрузка в Excel','export')],[button('Управление','help')]];
async function admin(user,txt,cb) {
  const id=user.id,s=(t,r=adminNav)=>send('admin',id,t,r);
  if (!owner() && txt.startsWith('/claim ')) {
    const entered=Buffer.from(txt.slice(7)), secret=Buffer.from(process.env.OWNER_CODE||'');
    if (secret.length>=24 && entered.length===secret.length && timingSafeEqual(entered,secret)) {
      save('owner',id);
      return s('Доступ владельца подключён.');
    }
  }
  if (id!==owner()) return s('Доступ только владельцу.',[]);
  if (user.username) save('owner_username',user.username);
  const m=/^\/(\w+)(?:\s+([\s\S]+))?$/.exec(txt);
  const [,command='',arg='']=m||[];
  if (cb==='list' || command==='people') {
    const rows=all('SELECT * FROM people WHERE id>? ORDER BY id LIMIT 20',Number(arg)||0);
    return s(limits(rows.map(x=>'№'+x.id+' · '+x.name+' · '+(x.ref?'от №'+x.ref:'самостоятельно')))+(rows.length===20?'\nДалее /people '+rows.at(-1).id:''),[...rows.slice(0,10).map(x=>[button('Карточка №'+x.id,'p:'+x.id)]),...adminNav]);
  }
  if (cb?.startsWith('p:') || command==='person') {
    const p=person(Number(cb?.slice(2)||arg));
    if (!p) return s('Участник не найден.');
    const history=all('SELECT * FROM events WHERE partner=? ORDER BY id DESC LIMIT 15',p.id);
    const toMsk=(v)=>{const raw=String(v||''); if(!raw) return '—';
      const iso=raw.includes('T')?raw:raw.replace(' ','T')+'Z';
      const d=new Date(iso); if(isNaN(d)) return raw;
      return new Date(d.getTime()+3*3600*1000).toISOString().slice(0,16).replace('T',' ');};
    const msk=toMsk(p.registered_at||p.created);
    const fim=all('SELECT amount,paid_amount FROM finance WHERE partner=?',p.id);
    const fimAccr=fim.reduce((a,r)=>a+r.amount,0), fimPaid=fim.reduce((a,r)=>a+r.paid_amount,0);
    const moneyLine='\n💰 Начислено: '+fimAccr+' ₽ · выплачено: '+fimPaid+' ₽ · к выдаче: '+(fimAccr-fimPaid)+' ₽\n';
    return s('№'+p.id+' · '+p.name+moneyLine+'\nРегистрация (МСК): '+msk+'\nПригласил: '+(p.ref||'самостоятельно')+'\nТелефон: '+(p.phone||'не указан')+'\nКарта: '+(p.payout_card||'не указана')+'\nБанк: '+(p.payout_bank||'не указан')+'\n\nПриглашённые участники: '+(get('SELECT COUNT(*) c FROM people WHERE ref=?',p.id).c)+'\nУченики\n'+limits(all('SELECT * FROM leads WHERE partner=? ORDER BY id DESC LIMIT 12',p.id).map(x=>'№'+x.id+' · '+x.name+' · '+x.status))+'\n\nУчастники\n'+limits(all('SELECT * FROM people WHERE ref=? ORDER BY id DESC LIMIT 12',p.id).map(x=>'№'+x.id+' · '+x.name))+'\n\nАктивность (UTC)\n'+limits(history.map(x=>x.time+' · '+x.action)));
  }
  if (cb==='leads'||command==='leads') {
    const rows=all('SELECT * FROM leads WHERE id>? ORDER BY id DESC LIMIT 20',Number(arg)||0);
    return s('Заявки\n'+limits(rows.map(x=>{const who=(x.name||'без имени')+(x.username?' @'+x.username:'');
      const what=String(x.comment||'').replace(/\s+/g,' ').slice(0,60);
      const when=(x.created_at||'').slice(0,16).replace('T',' ');
      return '№'+x.id+' · '+x.status+' · от №'+x.partner+'\n  '+who+' · '+when+'\n  '+what+'\n  карточка: /lead '+x.id;})),[...adminNav]);
  }
  if (cb?.startsWith('leadview:')) return admin({id},'/lead',(cb.split(':')[1]||''));
  if (cb?.startsWith('leadwrite:')) return s('Напиши: /leadmsg '+(cb.split(':')[1]||'')+' текст сообщения ученику',[[button('← К заявке','leadview:'+(cb.split(':')[1]||''))],...adminNav]);
  if (command==='lead') {
    const x=get('SELECT * FROM leads WHERE id=?',Number(arg));
    if (!x) return s('Заявка не найдена.');
    const f=all('SELECT level,amount,paid_amount FROM finance WHERE lead=?',x.id);
    const accr=f.reduce((sum,r)=>sum+r.amount,0), pl=f.reduce((sum,r)=>sum+r.paid_amount,0);
    const money=f.length?('\n\n💰 Начислено: '+accr+' ₽ · выплачено: '+pl+' ₽ · к выдаче: '+(accr-pl)+' ₽'):
      '\n\n💰 Начислений ещё нет (/credit '+x.id+' 2000)';
    return s('Заявка №'+x.id+' · '+x.status+'\nУчастник №'+x.partner+'\n'+x.name+' · '+(x.username?'@'+x.username:'Telegram ID '+x.tg)+'\n'+x.comment+money+'\n\n/leadmsg '+x.id+' текст — написать ученику');
  }
  if (command==='leadmsg' || command==='reply') {
    const parsed=/^(\d+)\s+([\s\S]+)$/.exec(arg);
    if (!parsed) return s('Укажи номер и текст.');
    const [,key,body]=parsed;
    const question=command==='reply'?get('SELECT * FROM questions WHERE id=?',Number(key)):null;
    const tg=command==='reply'?person(question?.partner||0)?.tg:get('SELECT tg FROM leads WHERE id=?',Number(key))?.tg;
    if (!tg) return s('Запись не найдена.');
    try { await send('partner',tg,body); } catch { return s('Telegram не доставил сообщение.'); }
    if (question) run('UPDATE questions SET answer=? WHERE id=?',body.slice(0,1000),Number(key));
    return s('Сообщение доставлено.');
  }
  if (cb==='openq'||command==='questions') return s(limits(all('SELECT * FROM questions WHERE answer IS NULL AND id>? ORDER BY id LIMIT 10',Number(arg)||0).map(x=>'№'+x.id+' · от №'+x.partner+' · '+x.body.slice(0,220)+'\n/reply '+x.id+' текст')));
  if (cb==='structure'||command==='structure'||/^structure:\d+$/.test(cb||'')) {
    const rows=all(`SELECT p.id, p.name, p.ref,
        (SELECT COUNT(*) FROM people c WHERE c.ref=p.id) AS invited,
        (SELECT COUNT(*) FROM leads l WHERE l.partner=p.id) AS students,
        (SELECT COUNT(*) FROM finance f WHERE f.partner=p.id AND f.level=2) AS l2
      FROM people p ORDER BY p.id`);
    // Кнопка пагинации приходит callback-ом (txt пустой, arg пустой) — номер страницы берём из cb.
    const pageArg=/^structure:(\d+)$/.test(cb||'')?Number(cb.slice(10)):(Number(arg)||0);
    const page=Math.max(0,pageArg), perPage=15;
    const slice=rows.slice(page*perPage,page*perPage+perPage);
    const items=slice.map(x=>'№'+x.id+' '+x.name+' · пригласил участников: '+x.invited+' · учеников: '+x.students+(x.l2?' · 5%-начислений: '+x.l2:''));
    const pages=Math.ceil(rows.length/perPage);
    const pager=[];
    if (page>0) pager.push(button('← Пред','structure:'+(page-1)));
    if (page+1<pages) pager.push(button('Дальше →','structure:'+(page+1)));
    return s('🏢 Структура программы (кто кого привёл)'+(pages>1?' · '+(page+1)+'/'+pages:'')+'\n\n'+(limits(items,perPage)||'участников пока нет')+'\n\nВсего участников: '+rows.length+'\nУчеников: '+get('SELECT COUNT(*) c FROM leads').c,[...(pager.length?[pager]:[]),...adminNav]);
  }
  if (cb==='perpartner'||command==='perpartner') {
    const rows=all(`SELECT p.id, p.name,
        COALESCE(SUM(f.amount),0) AS accrued,
        COALESCE(SUM(f.paid_amount),0) AS paid,
        COALESCE(SUM(f.amount-f.paid_amount),0) AS pending,
        COUNT(DISTINCT CASE WHEN f.level=1 THEN f.lead END) AS students,
        COUNT(CASE WHEN f.level=2 THEN 1 END) AS l2
      FROM people p LEFT JOIN finance f ON f.partner=p.id
      GROUP BY p.id HAVING accrued>0 OR students>0 ORDER BY pending DESC, accrued DESC`);
    if (!rows.length) return s('Начислений пока нет.',[...adminNav]);
    const items=rows.map(x=>'№'+x.id+' '+x.name+'\n  учеников: '+x.students+' · начислено '+x.accrued+' ₽ · выплачено '+x.paid+' ₽ · к выплате '+x.pending+' ₽'+(x.l2?' · 5%-строк: '+x.l2:''));
    const tot=rows.reduce((a,x)=>({accrued:a.accrued+x.accrued,paid:a.paid+x.paid,pending:a.pending+x.pending}),{accrued:0,paid:0,pending:0});
    return s('💰 Итоги по людям · начислено '+tot.accrued+' ₽ · выплачено '+tot.paid+' ₽ · к выдаче '+tot.pending+' ₽\n\n'+limits(items)+'\n\nКарточка человека: /person номер',[...adminNav]);
  }
  if (cb==='accruals'||command==='accruals') {
    const rows=all('SELECT f.lead, f.partner, f.level, f.amount, f.paid_amount FROM finance f WHERE f.id>? ORDER BY f.id DESC LIMIT 25',Number(arg)||0);
    return s('Начисления (последние 25)\n'+limits(rows.map(x=>'Заявка №'+x.lead+' · уровень '+x.level+' · участник №'+x.partner+' · '+x.amount+' ₽ · выплачено '+x.paid_amount+' ₽')));
  }
  if (cb==='payments'||command==='payments'||/^payments:\d+$/.test(cb||'')) {
    const pPage=Math.max(0,Number((/^payments:(\d+)$/.exec(cb||'')||[])[1]||arg||0));
    const perPage=12;
    const pendingRows=all('SELECT f.lead, f.partner AS payee, f.level, f.amount, f.paid_amount FROM finance f WHERE f.amount>f.paid_amount ORDER BY f.lead, f.level');
    const pPages=Math.ceil(pendingRows.length/perPage);
    const slice=pendingRows.slice(pPage*perPage,pPage*perPage+perPage);
    const pPager=[];
    if (pPage>0) pPager.push(button('← Пред','payments:'+(pPage-1)));
    if (pPage+1<pPages) pPager.push(button('Дальше →','payments:'+(pPage+1)));
    const pBody=slice.map(x=>'Заявка №'+x.lead+' · участник №'+x.payee+(x.level===2?' (5% второго уровня)':'')+' · к выплате '+(x.amount-x.paid_amount)+' ₽').join('\n')||'выплат к выдаче нет';
    const sumPending=pendingRows.reduce((sum,x)=>sum+(x.amount-x.paid_amount),0);
    const payees=new Set(pendingRows.map(x=>x.payee)).size;
    return s('💸 К выплате: '+sumPending+' ₽ · строк '+pendingRows.length+' · человек '+payees+(pPages>1?' · страница '+(pPage+1)+'/'+pPages:'')+'\n\n'+pBody,[...(pPager.length?[pPager]:[]),...adminNav]);
  }
  if (cb==='export'||command==='export') {
    return s('📤 Выгрузка выплат в Excel (CSV, открывается двойным кликом)\n\nВыбери период:',[
      [button('Полная','exp:full'),button('За этот месяц','exp:month')],
      [button('С последней выгрузки','exp:since')],
      [button('CSV (полная)','exp:csv:full')],
      ...adminNav
    ]);
  }
  if (/^exp:(csv:)?(full|month|since)$/.test(cb||'')) {
    const asCsv=cb.startsWith('exp:csv:');
    const mode=cb.slice(asCsv?8:4);
    try {
      const lastId=mode==='since'?(Number(setting('last_export_batch')||0)||null):null;
      const result=buildExport({db,mode,sinceExportId:lastId,now:new Date()});
      if (!result.rows) return s('За выбранный период строк нет.',[[button('Выгрузка','export')],...adminNav]);
      const fileName=asCsv?result.fileName:result.fileName.replace(/\.csv$/,'.xlsx');
      const toNumber = (v,i) => (/^\d{1,9}$/.test(v) && [0,6,7,8,9].includes(i)) ? Number(v) : v;
      const rawRows=csvToRows(result.csv).map(r=>r.map((v,i)=>toNumber(v.startsWith("'")?v.slice(1):v,i)));
      const payload=asCsv?result.csv:buildXlsx({rows:rawRows});
      await sendDocument('admin',id,fileName,payload,'Выгрузка: '+mode+' · строк: '+result.rows,asCsv?'text/csv':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      markExported({db,batchId:result.batchId,file:fileName,now:new Date()});
      save('last_export_batch',String(result.batchId));
      action(null,'Выгрузка '+mode+' · строк '+result.rows);
      return s('Файл отправлен: '+fileName+'\nСтрок: '+result.rows+'\nПериод: '+(result.periodFrom||'—')+' … '+(result.periodTo||'—'),[[button('Выгрузка','export')],...adminNav]);
    } catch (error) {
      log.log({level:'error',scope:'admin',tg:id,action:'export:'+mode,error:error.message});
      return s('Не удалось сформировать выгрузку: '+error.message,[[button('Выгрузка','export')],...adminNav]);
    }
  }
  if (command==='status') {
    const [key,keyword]=arg.split(/\s+/);
    // Принимаем и русские слова, и английские ключи: в интерфейсе статусы русские,
    // и владелец естественно пишет «в работе», а не contact.
    const RU_ALIASES={'новая':'new','новый':'new','нова':'new','в работе':'contact','связались':'contact','оплачена':'paid','оплачено':'paid','оплачен':'paid','проведена':'closed','закрыта':'closed','отказ':'refund','возврат':'refund'};
    const normKeyword=String(keyword||'').toLowerCase();
    const alias=RU_ALIASES[normKeyword];
    if (!Object.hasOwn(statuses,keyword||'') && !alias) return s('Формат: /status номер статус\nСтатусы: новая · в работе · оплачена · проведена · отказ\n(можно и латиницей: new, contact, paid, closed, refund)');
    if (alias) keyword=alias;
    const x=get('SELECT * FROM leads WHERE id=?',Number(key));
    if (!x) return s('Заявка не найдена.');
    const target=statuses[keyword];
    if (x.status===target) return s('Статус уже установлен.');
    db.exec('BEGIN IMMEDIATE');
    try {
      run('UPDATE leads SET status=? WHERE id=?',target,x.id);
      action(x.partner,'Заявка №'+x.id+' · '+target);
      const ownerRow=get('SELECT tg FROM people WHERE id=?',x.partner);
      if (ownerRow?.tg) await notifyParticipant(ownerRow.tg,'Заявка №'+x.id+' — новый статус: '+target);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return s('Статус заявки обновлён. Уже начисленное вознаграждение сохранено.');
  }
  if (command==='studentcontact') {
    const value=String(arg||'').trim().replace(/^@/,'').replace(/^https?:\/\/t\.me\//,'');
    if (!value) return s('Сейчас учеников передаём: @'+studentContact()+'\nhttps://t.me/'+studentContact()+'\n\nСменить: /studentcontact username');
    if (!/^[A-Za-z0-9_]{4,32}$/.test(value)) return s('Некорректный username. Пример: /studentcontact EssentialRepet');
    save('student_contact',value);
    return s('Учеников теперь передаём: @'+value+'\nhttps://t.me/'+value+'\n\nУчастники увидят это в разделе «Ссылка для учеников».');
  }
  if (command==='credit') {
    const input=/^(\d+)\s+([1-9]\d{0,7})(?:\s+(\S{1,32}))?$/.exec(arg);
    if (!input) return s('Формат: /credit номер_заявки стоимость_урока [метка_урока]\nПример: /credit 1 2000 u12\nМетка защищает от повторного начисления за тот же урок.');
    const x=get('SELECT * FROM leads WHERE id=?',Number(input[1]));
    if (x?.status!=='оплачена') return s('Сначала отметь оплату курса командой /status номер paid.');
    const tag=input[3]||('auto-'+(get('SELECT COUNT(*) c FROM finance WHERE lead=?',x.id).c+1)+'-'+String(Date.now()).slice(-6));
    const result=accrueLesson({db,leadId:x.id,lessonCostRub:Number(input[2]),eventKey:'lesson:'+x.id+':'+tag,now:new Date()});
    if (!result.ok) return s('Не начислено: '+(result.error||'ошибка расчёта'));
    if (result.alreadyExists) return s('Этот урок уже учтён (метка '+tag+'). Повторно не начисляю.');
    action(x.partner,'Комиссия '+result.level1.amount+' ₽ за урок по заявке №'+x.id);
    const accOwner=get('SELECT tg FROM people WHERE id=?',result.level1.partner);
    if (accOwner?.tg) await notifyParticipant(accOwner.tg,'Начислено '+result.level1.amount+' ₽ (20%) по заявке №'+x.id+'.');
    if (result.level2) {
      const accL2=get('SELECT tg FROM people WHERE id=?',result.level2.partner);
      if (accL2?.tg) await notifyParticipant(accL2.tg,'Начислено '+result.level2.amount+' ₽ (5% за участника) по заявке №'+x.id+'.');
    }
    const lines=['Начислено '+result.level1.amount+' ₽ участнику №'+result.level1.partner+' (20%)'];
    if (result.level2) lines.push('Второй уровень: '+result.level2.amount+' ₽ участнику №'+result.level2.partner+' (5%)');
    if (result.level1.capped) lines.push('Потолок 2 000 ₽ по этому ученику достигнут.');
    if (!input[3]) lines.push('Метка урока: '+tag+'. Для защиты от случайного повтора указывай свою: /credit '+x.id+' '+input[2]+' u-12');
    return s(lines.join('\n'));
  }
  if (command==='paid') {
    const input=/^(\d+)$/.exec(arg);
    if (!input) return s('Формат: /paid номер_заявки');
    const x=get('SELECT * FROM leads WHERE id=?',Number(input[1]));
    if (!x) return s('Заявка не найдена.');
    const result=payoutLead({db,leadId:x.id,now:new Date()});
    if (!result.ok) return s('Не выплачено: '+(result.error||'ошибка'));
    if (!result.amount) return s('Ожидающей выплаты нет.');
    action(x.partner,'Выплата '+result.amount+' ₽ по заявке №'+x.id);
    return s('Выплачено '+result.amount+' ₽: '+result.rows.map(r=>'№'+r.partner+' '+r.amount+' ₽ (уровень '+r.level+')').join(', '));
  }
  if (command==='contact') {
    const value=(arg||'').trim().replace(/^@/,'');
    if (!value) {
      const current=setting('owner_username');
      return s('Контакт для вопросов: '+(current?'@'+current:'не задан')+'\n\n/contact @username — задать\n/contact auto — брать ваш username автоматически');
    }
    if (value==='auto') { run('DELETE FROM settings WHERE key=?','owner_contact'); return s('Контакт снова берётся из вашего профиля.'); }
    if (!/^[A-Za-z0-9_]{4,32}$/.test(value)) return s('Некорректный username. Пример: /contact @flago33');
    save('owner_contact',value);
    return s('Контакт для вопросов: @'+value);
  }
  if (command==='terms' && arg) {
    save('terms',arg);
    return s('Условия опубликованы.');
  }
  if (command==='course') {
    const match=/^(ege|oge|olymp)\s+([\s\S]+)$/.exec(arg);
    if (!match) return s('Формат /course ege|oge|olymp описание');
    save('course:'+match[1],match[2]);
    return s('Описание обновлено.');
  }
  return s('Управление программой\n\n/person 100 — карточка\n/people 0 — список\n/lead 1 — детали заявки\n/status 1 contact — статус (new, contact, paid, closed, refund)\n/leadmsg 1 текст — сообщение ученику\n/reply 1 текст — ответ участнику\n/contact @username — контакт для вопросов (auto — из профиля)\n/export — выгрузка выплат (полная, за месяц, с последней)\n/credit 1 2000 — начислить 20% за проведённый и оплаченный урок стоимостью 2 000 ₽ (лимит 2 000 ₽ на ученика)\n/paid 1 — выплатить текущую сумму по заявке\n/terms текст — опубликовать условия\n/course ege описание — обновить курс (ege, oge, olymp)');
}
async function poll(scope,handler) {
  // offset не храним между перезапусками: после рестарта шлюза старый offset
  // выбрасывает апдейты с меньшим update_id без обработки (тихая потеря сообщений).
  let offset=0;
  while (true) {
    try {
      const updates=await api(scope,'getUpdates',{offset,timeout:30,allowed_updates:['message','callback_query']});
      for (const u of updates) {
        const q=u.callback_query, msg=u.message||q?.message, user=q?.from||msg?.from;
        if (msg?.chat.type==='private' && user) {
          if (q) await api(scope,'answerCallbackQuery',{callback_query_id:q.id}).catch(()=>{});
          log.log({level:'info',scope,tg:user.id,action:q?('cb:'+(q.data||'')):('msg:'+(msg?.text||'').slice(0,120))});
          await handler(user,q?'':msg?.text?.trim()||'',q?.data).catch(e=>{ log.log({level:'error',scope,tg:user.id,action:'handler',error:e.message}); console.warn(scope+' '+e.message); });
        }
        offset=u.update_id+1;
        save('offset:'+scope,offset);
      }
    } catch (e) {
      log.log({level:'error',scope,action:'poll',error:e.message});
      console.warn(scope+' '+e.message);
      await new Promise(resolve=>setTimeout(resolve,2500));
    }
  }
}
if (process.argv.includes('--self-test')) {
  const assert=(await import('node:assert/strict')).default;
  register({id:11,first_name:'First'},null);
  register({id:12,first_name:'Second'},100);
  register({id:12,first_name:'Second'},null);
  assert.equal(person(100).tg,11);
  assert.equal(person(101).ref,100);
  assert.equal(get('SELECT count(*) AS n FROM people').n,2);
  const sent = [];
  globalThis.fetch = async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return { json: async () => ({ok:true,result:{}}) };
  };
  save('owner',77);
  publicName='example_bot';
  const student={id:21,first_name:'Student'};
  await partner(student,'/start lead_100');
  await partner(student,'11 класс, ЕГЭ, математика');
  assert.equal(get('SELECT * FROM leads WHERE id=1').partner,100);
  await admin({id:78},'/status 1 paid');
  assert.equal(get('SELECT status FROM leads WHERE id=1').status,'новая');
  await admin({id:77},'/status 1 paid');
  await admin({id:77},'/credit 1 2000');
  await admin({id:77},'/credit 1 2000');
  await admin({id:77},'/paid 1');
  const agg=get('SELECT SUM(amount) amount, SUM(paid_amount) paid_amount, MIN(paid) paid FROM finance WHERE lead=1');
  assert.deepEqual([agg.amount,agg.paid,agg.paid_amount],[800,1,800]);
  await partner({id:11},'','ask');
  await partner({id:11},'Когда выплата?');
  await admin({id:77},'/reply 1 В пятницу');
  assert.equal(get('SELECT answer FROM questions WHERE id=1').answer,'В пятницу');
  save('owner_username','example_owner');
  await partner({id:11},'','questions');
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].url,'https://t.me/example_owner');
  await partner({id:11},'','terms');
  // условия режутся на страницы: первая страница — начало programTerms без заголовка-счётчика
  assert.ok(sent.at(-1).text.includes(programTerms.slice(0,200)), 'первая страница условий — начало текста');
  assert.ok(sent.at(-1).reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='terms:1'), 'есть кнопка «Дальше»');
  await partner({id:11},'','guides');
  const guideButtons=sent.at(-1).reply_markup.inline_keyboard.flat();
  assert.deepEqual(guideButtons.filter(x=>x.callback_data?.startsWith('g:')).map(x=>x.callback_data),
    Array.from({length:5},(_,i)=>'g:'+i));
  await partner({id:11},'','g:4');
  assert.ok(sent.at(-1).text.includes(guides[4][1]));
  for (const [key,[,,url]] of Object.entries(lessons)) {
    await partner({id:11},'','lesson:'+key);
    assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].url,url);
  }
  await partner({id:11},'','invitations');
  assert.equal(sent.at(-1).reply_markup.inline_keyboard.length,invitations.length+1);
  await partner({id:11},'','invite:0');
  assert.ok(sent.at(-1).text.includes('https://t.me/example_bot?start=lead_100'),'ссылка ученика включена по умолчанию — это главная воронка');
  await partner({id:11},'','mylink');
  assert.ok(sent.at(-1).text.includes('start=lead_100'),'кнопка «Ссылка для учеников» отдаёт ссылку и готовое сообщение');
  assert.ok(sent.at(-1).text.includes('@EssentialRepet'),'экран ссылки называет координатора для передачи учеников');
  save('student_link_enabled','0');
  await partner({id:11},'','mylink');
  assert.ok(sent.at(-1).text.includes('отключена владельцем'),'флаг 0 отключает ссылку — проверили обратное состояние');
  save('student_link_enabled','1');
  assert.ok(sent.some(x=>x.chat_id===77 && x.text.includes('Новая заявка №1 от участника №100')));
  // ── регистрация по реферальной ссылке с реквизитами (ТЗ п.1, п.12) ──────────
  const newbie={id:31,first_name:'Новичок'};
  await partner(newbie,'/start ref_100');
  assert.ok(sent.at(-1).text.includes('Тебя пригласил участник №100'),'приветствие называет пригласившего');
  await partner(newbie,'+7 999 111-22-33');
  await partner(newbie,'4276 1234 5678 9012');
  await partner(newbie,'Сбербанк');
  const nb=get('SELECT * FROM people WHERE tg=?',newbie.id);
  assert.equal(nb.ref,100,'реферал закреплён автоматически');
  assert.equal(nb.phone,'+79991112233');
  assert.equal(nb.payout_card,'4276123456789012');
  assert.equal(nb.payout_bank,'Сбербанк');
  await partner(newbie,'','profile');
  assert.ok(sent.at(-1).text.includes('4276123456789012'),'профиль показывает реквизиты участнику');
  // ── второй уровень 5% (ТЗ п.7, п.8) ────────────────────────────────────────
  const student2={id:32,first_name:'Второй ученик'};
  await partner(student2,'/start lead_101');
  await partner(student2,'10 класс, ОГЭ, физика');
  const lead2=get('SELECT * FROM leads WHERE tg=?',student2.id);
  await admin({id:77},'/status '+lead2.id+' paid');
  await admin({id:77},'/credit '+lead2.id+' 2000');
  const lvl2=get('SELECT * FROM finance WHERE lead=? AND level=2',lead2.id);
  assert.ok(lvl2,'начислен второй уровень');
  assert.equal(lvl2.partner,100);
  assert.equal(lvl2.amount,20);
  // ── идемпотентность начисления ─────────────────────────────────────────────
  await admin({id:77},'/credit '+lead2.id+' 500 dup1');
  const countA=get('SELECT COUNT(*) c FROM finance WHERE lead=?',lead2.id).c;
  await admin({id:77},'/credit '+lead2.id+' 500 dup1');
  const countB=get('SELECT COUNT(*) c FROM finance WHERE lead=?',lead2.id).c;
  assert.equal(countB,countA,'повтор с той же меткой урока не начисляет');
  // ── выгрузка: полная → since не повторяет ─────────────────────────────────
  const full=buildExport({db,mode:'full',now:new Date()});
  assert.ok(full.rows>0 && full.csv.includes('участник'),'полная выгрузка не пустая');
  markExported({db,batchId:full.batchId,file:full.fileName,now:new Date()});
  const since=buildExport({db,mode:'since',sinceExportId:full.batchId,now:new Date()});
  assert.equal(since.rows,0,'since не повторяет выгруженное');
  console.log('Проверены регистрация по ссылке, реквизиты, второй уровень 5%, идемпотентность и выгрузка.');
  // ── админка как оргпульт: структура и итоги по людям ──────────────────────
  await admin({id:77},'','structure');
  assert.ok(sent.at(-1).text.includes('Структура программы'),'раздел «Структура» отвечает');
  assert.ok(/пригласил участников/.test(sent.at(-1).text),'в структуре видно, кто кого привёл');
  await admin({id:77},'','perpartner');
  assert.ok(/Итоги по людям|Начислений пока нет/.test(sent.at(-1).text),'раздел «Итоги по людям» отвечает');
  console.log('Проверены орг-разделы админки (структура, итоги по людям).');
  // ── новые материалы: FAQ, план недели, скрипты, визитки ────────────────────
  await partner({id:11},'','faq');
  assert.ok(sent.at(-1).text.includes('Частые вопросы'),'раздел FAQ открывается');
  await partner({id:11},'','faq:0');
  assert.ok(sent.at(-1).text.length>40,'ответ на первый вопрос непустой');
  await partner({id:11},'','week1');
  assert.ok(sent.at(-1).text.includes('День 1'),'план первой недели отдаётся');
  await partner({id:11},'','scripts_lib');
  assert.ok(sent.at(-1).text.includes('Скрипты первого контакта'),'список скриптов открывается');
  await partner({id:11},'','script:0');
  assert.ok(sent.at(-1).text.length>60,'скрипт отдаётся целиком');
  await partner({id:11},'','cards');
  assert.ok(sent.at(-1).text.includes('Визитки для 4 аудиторий'),'визитки открываются');
  await partner({id:11},'','card:parent');
  assert.ok(sent.at(-1).text.length>80,'визитка для родителя непустая');
  console.log('Проверены новые материалы: FAQ, план недели, скрипты, визитки.');
} else if (process.argv.includes('--owner-code')) {
  console.log(randomBytes(24).toString('hex'));
} else {
  if (!tokens.partner || !tokens.admin || tokens.partner===tokens.admin) throw Error('Нужны два разных токена BotFather.');
  const [a,b]=await Promise.all([api('partner','getMe'),api('admin','getMe')]);
  publicName=a.username;
  if (owner()) {
    const profile=await api('admin','getChat',{chat_id:owner()}).catch(()=>null);
    if (profile) save('owner_username',profile.username||'');
  }
  log.log({level:'info',scope:'startup',action:'bots_started',payload:'@'+a.username+' / @'+b.username});
  console.log('Боты запущены: @'+a.username+' и @'+b.username);
  await Promise.all([poll('partner',partner),poll('admin',admin)]);
}



