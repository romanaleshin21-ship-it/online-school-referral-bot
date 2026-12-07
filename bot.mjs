import { DatabaseSync } from 'node:sqlite';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { guides, invitations, lessons, programTerms, teachers, teacherIntro } from './content.mjs';

const db = new DatabaseSync(process.env.BOT_DB || (process.argv.includes('--self-test') || process.argv.includes('--owner-code') ? ':memory:' : fileURLToPath(new URL('./data.sqlite', import.meta.url))));
db.exec(`
PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS people(id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, ref INTEGER REFERENCES people, created TEXT DEFAULT CURRENT_TIMESTAMP);
INSERT OR IGNORE INTO sqlite_sequence(name,seq) SELECT 'people',99 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='people') AND NOT EXISTS(SELECT 1 FROM people);
CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people NOT NULL, tg INTEGER UNIQUE NOT NULL, name TEXT NOT NULL, username TEXT, comment TEXT NOT NULL, status TEXT DEFAULT 'новая');
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, action TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS finance(lead INTEGER PRIMARY KEY REFERENCES leads, amount INTEGER NOT NULL CHECK(amount>0), paid INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY, partner INTEGER REFERENCES people, body TEXT, answer TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS states(scope TEXT, tg INTEGER, value TEXT, PRIMARY KEY(scope,tg));
`);
const get = (sql,...args) => db.prepare(sql).get(...args);
const all = (sql,...args) => db.prepare(sql).all(...args);
const run = (sql,...args) => db.prepare(sql).run(...args);
try { db.exec('ALTER TABLE finance ADD COLUMN paid_amount INTEGER NOT NULL DEFAULT 0 CHECK(paid_amount>=0)'); }
catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
run('UPDATE finance SET paid_amount=amount WHERE paid=1 AND paid_amount=0');
const setting = key => get('SELECT value FROM settings WHERE key=?',key)?.value;
const save = (key,value) => run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key,String(value));
if (setting('terms_version') !== 'lesson-commission-20pct-cap-2000-v1') {
  save('terms',programTerms);
  save('terms_version','lesson-commission-20pct-cap-2000-v1');
}
const person = id => get('SELECT * FROM people WHERE id=?',id);
const action = (p,value) => run('INSERT INTO events(partner,action) VALUES(?,?)',p,value);
const limits = rows => rows.join('\n') || 'Пока пусто.';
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
    response = await fetch('https://api.telegram.org/bot'+tokens[scope]+'/'+method,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      signal:AbortSignal.timeout(45000)
    });
  } catch { throw Error('Telegram недоступен'); }
  const data = await response.json();
  if (!data.ok) throw Error(method+' — Telegram '+data.error_code);
  return data.result;
}
const button = (text,callback_data) => ({text,callback_data});
const back = [button('Главное меню','menu')];
function send(scope,id,message,rows=[]) {
  return api(scope,'sendMessage',{chat_id:id,text:message.slice(0,4000),...(rows.length?{reply_markup:{inline_keyboard:rows}}:{})});
}
const owner = () => Number(setting('owner') || process.env.OWNER_TELEGRAM_ID || 0);
async function notify(message) {
  if (owner()) await send('admin',owner(),message).catch(e=>console.warn(e.message));
}
function state(scope,id,value) {
  if (value === undefined) return get('SELECT value FROM states WHERE scope=? AND tg=?',scope,id)?.value;
  if (!value) return run('DELETE FROM states WHERE scope=? AND tg=?',scope,id);
  return run('INSERT INTO states VALUES (?,?,?) ON CONFLICT(scope,tg) DO UPDATE SET value=excluded.value',scope,id,value);
}
const link = (p,type) => 'https://t.me/'+publicName+'?start='+type+'_'+p;
function register(user,ref) {
  return run('INSERT INTO people(tg,name,ref) VALUES(?,?,?) ON CONFLICT(tg) DO NOTHING',user.id,user.first_name,ref);
}
function partnerMenu(s,p) {
  return s('Мажордом №'+p.id+'\nПриглашение для мажордомов: '+link(p.id,'ref')+'\nСсылка для учеников: '+link(p.id,'lead'),[
    [button('Финансы','money'),button('Ученики и менеджеры','people')],
    [button('Вопросы','questions'),button('Условия','terms')],
    [button('Как привлекать учеников','guides'),button('Курсы','courses')],
    [button('Готовые приглашения','invitations'),button('Преподаватели','teachers')]
  ]);
}
async function partner(user,txt,cb) {
  const id=user.id, s=(t,r)=>send('partner',id,t,r), p=get('SELECT * FROM people WHERE tg=?',id);
  const current=state('partner',id);
  const start=/^\/start(?: (\S+))?$/.exec(txt);
  if (start) {
    state('partner',id,'');
    const lead=/^lead_(\d+)$/.exec(start[1]||'');
    if (lead && person(Number(lead[1]))) {
      if (p?.id===Number(lead[1])) return s('Это твоя ссылка для учеников.',[back]);
      if (get('SELECT id FROM leads WHERE tg=?',id)) return s('Ваша заявка уже зарегистрирована.');
      state('partner',id,'lead:'+lead[1]);
      return s('Оставьте заявку на подбор репетитора: напишите класс, экзамен, предмет и удобное время. Отправляя сообщение, вы соглашаетесь передать эти данные координатору EDUCATION TRAFFIC, чтобы он связался с вами в Telegram, уточнил цену и помог записаться на бесплатный пробный урок.',[[button('Отмена','cancel')]]);
    }
    if (p) return partnerMenu(s,p);
    const ref=/^ref_(\d+)$/.exec(start[1]||'');
    return s('Партнёрская программа EDUCATION TRAFFIC по подбору репетиторов для ЕГЭ, ОГЭ, школьных предметов и олимпиад.',[[button('Зарегистрироваться','join'+(ref?':'+ref[1]:''))]]);
  }
  if (cb==='cancel') {
    state('partner',id,'');
    return p?partnerMenu(s,p):s('Действие отменено.');
  }
  if (current?.startsWith('lead:') && txt && !cb && !txt.startsWith('/')) {
    const ref=Number(current.split(':')[1]);
    const result=run('INSERT INTO leads(partner,tg,name,username,comment) VALUES(?,?,?,?,?) ON CONFLICT(tg) DO NOTHING',ref,id,user.first_name,user.username||null,txt.slice(0,1000));
    state('partner',id,'');
    if (result.changes) {
      action(ref,'Заявка №'+result.lastInsertRowid);
      await notify('Новая заявка №'+result.lastInsertRowid+' от партнёра №'+ref+'\n'+user.first_name+(user.username?' · @'+user.username:'')+' · Telegram ID '+id+'\n'+txt.slice(0,1000));
    }
    return s('Спасибо! Заявка зарегистрирована. Координатор EDUCATION TRAFFIC свяжется с вами в Telegram, уточнит стоимость и расписание и поможет записаться на бесплатный пробный урок.');
  }
  if (!p) {
    if (cb?.startsWith('join')) {
      const ref=Number(cb.split(':')[1]);
      state('partner',id,'join');
      return s('Кто тебя пригласил? Введи номер мажордома.',[
        ...(ref&&person(ref)?[[button('Пригласил №'+ref,'ref:'+ref)]]:[]),
        [button('Пришёл сам','ref:none')]
      ]);
    }
    if (current==='join' && (txt || cb?.startsWith('ref:'))) {
      const input=cb?cb.slice(4):txt;
      const ref=input==='none'?null:/^\d{3,12}$/.test(input)?Number(input):0;
      if (ref!==null && !person(ref)) return s('Такого номера нет. Введи другой номер или выбери «Пришёл сам».',[[button('Пришёл сам','ref:none')]]);
      const result=register(user,ref);
      const newPartner=get('SELECT * FROM people WHERE tg=?',id);
      state('partner',id,'');
      if (result.changes) {
        action(newPartner.id,'Регистрация');
        await notify('Новый мажордом №'+newPartner.id+' — '+newPartner.name+'\n'+(ref?'Пригласил №'+ref:'Пришёл самостоятельно'));
      }
      return partnerMenu(s,newPartner);
    }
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
    money:'Финансы',people:'Ученики и менеджеры',students:'Список учеников',refs:'Список менеджеров',
    questions:'Вопросы',ask:'Открыл форму вопроса',terms:'Условия',guides:'Обучение',courses:'Курсы',teachers:'Преподаватели',menu:'Главное меню'
  })[cb] || (cb.startsWith('g:')? 'Гайд: '+(guides[Number(cb.slice(2))]?.[0]||'') : cb.startsWith('c:') ? 'Курс: '+(courses[cb.slice(2)]?.[0]||'') : cb));
  if (cb==='ask') {
    state('partner',id,'question');
    return s('Напиши вопрос одним сообщением.',[[button('Отмена','cancel')]]);
  }
  if (cb==='menu') state('partner',id,'');
  if (cb==='money') {
    const items=all('SELECT f.* FROM finance f JOIN leads l ON l.id=f.lead WHERE l.partner=? ORDER BY f.lead DESC',p.id);
    const pending=items.reduce((sum,x)=>sum+(x.amount-x.paid_amount),0);
    const paid=items.reduce((sum,x)=>sum+x.paid_amount,0);
    const accrued=items.reduce((sum,x)=>sum+x.amount,0);
    return s('Начислено всего: '+accrued+' ₽\nОжидает выплаты: '+pending+' ₽\nВыплачено: '+paid+' ₽\n\nПоследние начисления\n'+limits(items.slice(0,25).map(x=>'Заявка №'+x.lead+' · начислено '+x.amount+' ₽ · выплачено '+x.paid_amount+' ₽ · к выплате '+(x.amount-x.paid_amount)+' ₽')),[back]);
  }
  if (cb==='people') return s('Кого показать?',[[button('Ученики','students'),button('Менеджеры','refs')],back]);
  if (cb==='students') return s(limits(all('SELECT id,status FROM leads WHERE partner=? ORDER BY id DESC LIMIT 40',p.id).map(x=>'Заявка №'+x.id+' · '+x.status)),[back]);
  if (cb==='refs') return s(limits(all('SELECT id,name FROM people WHERE ref=? ORDER BY id DESC LIMIT 40',p.id).map(x=>'№'+x.id+' · '+x.name)),[back]);
  if (cb==='questions') {
    const username=setting('owner_username');
    const contact=username?'https://t.me/'+username:owner()?'tg://user?id='+owner():null;
    return s('По всем вопросам пиши владельцу проекта в Telegram.'+(username?'\n@'+username:''),[
      ...(contact?[[{text:'Написать владельцу',url:contact}]]:[]),back
    ]);
  }
  if (cb==='terms') return s(setting('terms')||programTerms,[back]);
  if (cb==='guides' || /^gp:[0-4]$/.test(cb||'')) {
    const page=cb==='guides'?0:Number(cb.slice(3));
    const first=page*guidePageSize;
    const nav=[];
    if (page>0) nav.push(button('← Назад','gp:'+(page-1)));
    if (first+guidePageSize<guides.length) nav.push(button('Дальше →','gp:'+(page+1)));
    return s('Выбери способ привлечения · '+(page+1)+'/'+Math.ceil(guides.length/guidePageSize),[
      ...guides.slice(first,first+guidePageSize).map(([title],i)=>[button((first+i+1)+'. '+title,'g:'+(first+i))]),
      ...(nav.length?[nav]:[]),back
    ]);
  }
  if (cb?.startsWith('g:') && guides[Number(cb.slice(2))]) {
    const [title,body]=guides[Number(cb.slice(2))];
    return s(title+'\n\n'+body+'\n\nТвоя ссылка для учеников\n'+link(p.id,'lead'),[[button('К списку способов','gp:'+Math.floor(Number(cb.slice(2))/guidePageSize))],back]);
  }
  if (cb==='teachers') return s(teacherIntro+'\n\nВыбери преподавателя:',[
    ...teachers.map(([key,name])=>[button(name,'teacher:'+key)]),back
  ]);
  if (cb?.startsWith('teacher:')) {
    const teacher=teachers.find(([key])=>key===cb.slice(8));
    if (!teacher) return s('Такого преподавателя нет в списке.',[[button('К преподавателям','teachers')],back]);
    const [,name,subjects,experience]=teacher;
    return s('🎓 '+name+'\n\n📚 '+subjects+'\n\n✨ '+experience+'\n\nРезультаты приведены по данным команды и не гарантируют конкретный балл. Чтобы обсудить запрос, укажи класс, экзамен, предмет и удобное время. Координатор EDUCATION TRAFFIC поможет уточнить цену и записаться на бесплатный пробный урок.',[[button('К преподавателям','teachers')],back]);
  }
  if (cb==='invitations') return s('Выбери шаблон. Подставь свои детали и ссылку; пиши только тем, кому это актуально. Для публикации в группе сначала проверь правила и получи разрешение администратора.',[
    ...invitations.map(([title],i)=>[button(title,'invite:'+i)]),back
  ]);
  if (/^invite:\d+$/.test(cb||'')) {
    const index=Number(cb.slice(7));
    const invitation=invitations[index];
    if (invitation) return s(invitation[1]+(invitation[2]===false?'':'\n'+link(p.id,'lead')),[[button('Все приглашения','invitations')],back]);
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
    return s(courses[k][0]+'\n\n'+(setting('course:'+k)||courses[k][1])+'\n\nСсылка для заявок: '+link(p.id,'lead'),[[button('Программы школы','school_courses')],back]);
  }
  return partnerMenu(s,p);
}
const adminNav=[[button('Мажордомы','list'),button('Заявки','leads')],[button('Вопросы','openq'),button('Выплаты','payments')],[button('Управление','help')]];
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
    if (!p) return s('Мажордом не найден.');
    const history=all('SELECT * FROM events WHERE partner=? ORDER BY id DESC LIMIT 15',p.id);
    return s('№'+p.id+' · '+p.name+'\nРегистрация (UTC): '+p.created+'\nПригласил: '+(p.ref||'самостоятельно')+'\n\nУченики\n'+limits(all('SELECT * FROM leads WHERE partner=? ORDER BY id DESC LIMIT 12',p.id).map(x=>'№'+x.id+' · '+x.name+' · '+x.status))+'\n\nМенеджеры\n'+limits(all('SELECT * FROM people WHERE ref=? ORDER BY id DESC LIMIT 12',p.id).map(x=>'№'+x.id+' · '+x.name))+'\n\nАктивность (UTC)\n'+limits(history.map(x=>x.time+' · '+x.action)));
  }
  if (cb==='leads'||command==='leads') {
    return s(limits(all('SELECT * FROM leads WHERE id>? ORDER BY id LIMIT 20',Number(arg)||0).map(x=>'№'+x.id+' · '+x.status+' · от №'+x.partner+' · /lead '+x.id)));
  }
  if (command==='lead') {
    const x=get('SELECT * FROM leads WHERE id=?',Number(arg));
    return s(x?'Заявка №'+x.id+' · '+x.status+'\nМажордом №'+x.partner+'\n'+x.name+' · '+(x.username?'@'+x.username:'Telegram ID '+x.tg)+'\n'+x.comment+'\n\n/leadmsg '+x.id+' текст':'Заявка не найдена.');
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
  if (cb==='payments'||command==='payments') return s(limits(all('SELECT f.*,l.partner FROM finance f JOIN leads l ON l.id=f.lead WHERE f.amount>f.paid_amount AND f.lead>? ORDER BY f.lead LIMIT 25',Number(arg)||0).map(x=>'Заявка №'+x.lead+' · мажордом №'+x.partner+' · к выплате '+(x.amount-x.paid_amount)+' ₽')));
  if (command==='status') {
    const [key,keyword]=arg.split(/\s+/);
    if (!Object.hasOwn(statuses,keyword||'')) return s('Формат /status номер new|contact|paid|closed|refund');
    const x=get('SELECT * FROM leads WHERE id=?',Number(key));
    if (!x) return s('Заявка не найдена.');
    const target=statuses[keyword];
    if (x.status===target) return s('Статус уже установлен.');
    db.exec('BEGIN IMMEDIATE');
    try {
      run('UPDATE leads SET status=? WHERE id=?',target,x.id);
      action(x.partner,'Заявка №'+x.id+' · '+target);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return s('Статус заявки обновлён. Уже начисленное вознаграждение сохранено.');
  }
  if (command==='credit'||command==='paid') {
    const input=(command==='credit'?/^(\d+)\s+([1-9]\d{0,7})$/:/^(\d+)$/).exec(arg);
    if (!input) return s(command==='credit'?'Формат /credit номер стоимость_проведённого_урока_в_рублях':'Формат /paid номер');
    const x=get('SELECT * FROM leads WHERE id=?',Number(input[1]));
    if (x?.status!=='оплачена') return s('Сначала отметь оплату курса командой /status номер paid.');
    if (command==='credit') {
      const current=get('SELECT amount,paid_amount FROM finance WHERE lead=?',x.id)||{amount:0,paid_amount:0};
      const base=Math.min(2000-current.amount,Math.round(Number(input[2])*0.2));
      if (base<=0) return s('Лимит вознаграждения 2 000 ₽ по этому ученику уже достигнут.');
      const amount=current.amount+base;
      run('INSERT INTO finance(lead,amount,paid,paid_amount) VALUES(?,?,0,0) ON CONFLICT(lead) DO UPDATE SET amount=excluded.amount,paid=CASE WHEN excluded.amount<=finance.paid_amount THEN 1 ELSE 0 END',x.id,amount);
      action(x.partner,'Комиссия '+base+' ₽ за урок по заявке №'+x.id);
      return s('Начислено '+base+' ₽ (20% от '+Number(input[2])+' ₽). Всего по ученику: '+amount+' из 2 000 ₽. К выплате сейчас: '+(amount-current.paid_amount)+' ₽.');
    }
    const result=run('UPDATE finance SET paid=1,paid_amount=amount WHERE lead=? AND amount>paid_amount',x.id);
    if (result.changes) action(x.partner,'Выплата по заявке №'+x.id);
    return s(result.changes?'Выплата отмечена.':'Ожидающей выплаты нет.');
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
  return s('Управление программой\n\n/person 100 — карточка\n/people 0 — список\n/lead 1 — детали заявки\n/status 1 contact — статус (new, contact, paid, closed, refund)\n/leadmsg 1 текст — сообщение ученику\n/reply 1 текст — ответ мажордому\n/credit 1 2000 — начислить 20% за проведённый и оплаченный урок стоимостью 2 000 ₽ (лимит 2 000 ₽ на ученика)\n/paid 1 — выплатить текущую сумму по заявке\n/terms текст — опубликовать условия\n/course ege описание — обновить курс (ege, oge, olymp)');
}
async function poll(scope,handler) {
  let offset=Number(setting('offset:'+scope)||0);
  while (true) {
    try {
      const updates=await api(scope,'getUpdates',{offset,timeout:30,allowed_updates:['message','callback_query']});
      for (const u of updates) {
        const q=u.callback_query, msg=u.message||q?.message, user=q?.from||msg?.from;
        if (msg?.chat.type==='private' && user) {
          if (q) await api(scope,'answerCallbackQuery',{callback_query_id:q.id}).catch(()=>{});
          await handler(user,q?'':msg?.text?.trim()||'',q?.data).catch(e=>console.warn(scope+' '+e.message));
        }
        offset=u.update_id+1;
        save('offset:'+scope,offset);
      }
    } catch (e) {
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
  assert.deepEqual([...Object.values(get('SELECT amount,paid,paid_amount FROM finance WHERE lead=1'))],[800,1,800]);
  await partner({id:11},'','ask');
  await partner({id:11},'Когда выплата?');
  await admin({id:77},'/reply 1 В пятницу');
  assert.equal(get('SELECT answer FROM questions WHERE id=1').answer,'В пятницу');
  save('owner_username','example_owner');
  await partner({id:11},'','questions');
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].url,'https://t.me/example_owner');
  await partner({id:11},'','terms');
  assert.equal(sent.at(-1).text,programTerms);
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
  assert.ok(sent.at(-1).text.includes('https://t.me/example_bot?start=lead_100'));
  assert.ok(sent.some(x=>x.chat_id===77 && x.text.includes('Заявка №1 от мажордома №100')));
  console.log('Проверены регистрация, приглашение, заявка, ограничение доступа, выплаты и ответы.');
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
  console.log('Боты запущены: @'+a.username+' и @'+b.username);
  await Promise.all([poll('partner',partner),poll('admin',admin)]);
}



