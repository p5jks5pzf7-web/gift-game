// Gift Game: сервер + бот. Без зависимостей, нужен Node 18+.
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const E=process.env,PORT=+E.PORT||3000,TOKEN=E.BOT_TOKEN||'',DIR=E.DATA_DIR||path.join(__dirname,'data');
const ADMINS=(E.ADMIN_IDS||'').split(',').map(x=>x.trim()).filter(Boolean);
const AKEY=E.ANTHROPIC_API_KEY||'',MODEL=E.AI_MODEL||'claude-sonnet-4-6';
const GKEY=E.GEMINI_API_KEY||'',GMODEL=E.GEMINI_MODEL||'gemini-3.5-flash-lite';
const KEY=GKEY||AKEY;/* есть ключ Gemini (бесплатно) или Claude */
const HDZ_DAILY=+E.HDZ_DAILY||5,HDZ_GLOBAL=+E.HDZ_GLOBAL||300,MIN=+E.REF_MIN_SCORE||30;
const PUBLIC=E.PUBLIC_URL||(E.RAILWAY_PUBLIC_DOMAIN?'https://'+E.RAILWAY_PUBLIC_DOMAIN:E.RENDER_EXTERNAL_URL||'');
const APP_LINK=E.MINIAPP_LINK||'';

/* ---- база (JSON-файл) ---- */
fs.mkdirSync(DIR,{recursive:true});
const F=path.join(DIR,'db.json');let DB={users:{},hdz:{day:'',total:0,u:{}}};
try{DB=Object.assign(DB,JSON.parse(fs.readFileSync(F,'utf8')))}catch(e){}
let dirty=0;const touch=()=>{dirty=1};
const flush=()=>{if(!dirty)return;dirty=0;try{fs.writeFileSync(F+'.tmp',JSON.stringify(DB));fs.renameSync(F+'.tmp',F)}catch(e){console.error(e)}};
setInterval(flush,3000);process.on('SIGTERM',()=>{dirty=1;flush();process.exit(0)});

/* ---- проверка подписи Telegram ---- */
function verify(init){try{const p=new URLSearchParams(init||''),h=p.get('hash');if(!h||!TOKEN)return null;p.delete('hash');
const str=[...p.entries()].sort((a,b)=>a[0]<b[0]?-1:1).map(([k,v])=>k+'='+v).join('\n');
const sec=crypto.createHmac('sha256','WebAppData').update(TOKEN).digest(),c=crypto.createHmac('sha256',sec).update(str).digest('hex');
if(c.length!==h.length||!crypto.timingSafeEqual(Buffer.from(c),Buffer.from(h)))return null;
if(Date.now()/1000-(+p.get('auth_date')||0)>86400*3)return null;
const u=JSON.parse(p.get('user')||'null');return u&&u.id?u:null}catch(e){return null}}
function getU(tu,ref){const id=String(tu.id);let u=DB.users[id];
if(!u){u=DB.users[id]={id:+tu.id,s:0,n:'',e:'🎅',g:0,st:{},b:0};if(ref&&ref!==id&&DB.users[ref])u.ref=ref}
u.fn=String(tu.first_name||'').slice(0,30);u.un=String(tu.username||'').toLowerCase();u.last=Date.now();touch();return u}
const nm=u=>u.n||u.fn||'Игрок',act=()=>Object.values(DB.users).filter(u=>!u.b).sort((a,b)=>b.s-a.s);
const isAdm=u=>ADMINS.includes(String(u.id));
const pub=(u,list)=>({id:u.id,n:nm(u),e:u.e,g:u.g,u:u.un,s:u.s,last:u.last,st:u.st,rank:u.b?0:list.indexOf(u)+1});

/* ---- Claude ---- */
async function claude(system,content,max){
 if(GKEY){const parts=typeof content==='string'?[{text:content}]:content.map(x=>x.type==='image'?{inlineData:{mimeType:x.source.media_type,data:x.source.data}}:{text:x.text});
  const r=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+GMODEL+':generateContent',{method:'POST',headers:{'content-type':'application/json','x-goog-api-key':GKEY},body:JSON.stringify({systemInstruction:{parts:[{text:system}]},contents:[{role:'user',parts}],generationConfig:{maxOutputTokens:max*2}})});
  if(!r.ok)throw new Error('gemini '+r.status+' '+(await r.text()).slice(0,200));const j=await r.json();const t=((j.candidates||[])[0]||{}).content;const out=((t&&t.parts)||[]).map(x=>x.text||'').join('').trim();if(!out)throw new Error('gemini empty');return out}
 const r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'content-type':'application/json','x-api-key':KEY,'anthropic-version':'2023-06-01'},body:JSON.stringify({model:MODEL,max_tokens:max,system,messages:[{role:'user',content}]})});if(!r.ok)throw new Error('claude '+r.status);const j=await r.json();return(j.content||[]).map(x=>x.text||'').join('').trim()}
const rl={};const limited=(id,n,ms)=>{const t=Date.now(),a=(rl[id]=(rl[id]||[]).filter(x=>t-x<ms));if(a.length>=n)return true;a.push(t);return false};
const busyH=new Set();
const AISYS='Ты дружелюбный помощник игры Gift Game (Telegram Mini App): кейсы с NFT-подарками, апгрейд подарков (шанс = 90% × ставка / цена цели, максимум 75%, бросок честный), самолётик (шанс дойти до ×M = 95%/M), календарь, колесо удачи, друзья (+150 ⭐ за друга), рейтинг. Отвечай по-русски, коротко (до 6 строк), без markdown. Не обещай выигрыш.';

/* ---- API ---- */
const day=()=>new Date().toISOString().slice(0,10);
async function route(p,b,hdr){
 const user=verify(b.initData||hdr['x-init-data']);if(!user)return{ok:false,error:'auth'};const id=String(user.id);
 if(p==='/hello'){const ref=/^\d+$/.test(b.ref||'')?b.ref:'';const u=getU(user,ref);const mine=Object.values(DB.users).filter(x=>x.ref===id&&!x.rc).length;
  return{ok:true,botLink:APP_LINK||undefined,min:MIN,pending:mine,total:Object.keys(DB.users).length,hdz:KEY?1:0,hdzDaily:HDZ_DAILY,adm:isAdm(u)?1:0}}
 const u=getU(user,'');
 if(p==='/sync'){if(u.b)return{ok:true};const n=(x,m)=>Math.max(0,Math.min(m,Math.floor(+x||0))),st=b.st||{};
  u.s=n(b.score,1e9);u.n=String(b.nick||'').slice(0,20);const av=b.av||{};u.e=String(av.e||'🎅').slice(0,8);u.g=n(av.g,5);
  u.st={lvl:n(st.lvl,9999),open:n(st.open,1e7),kills:n(st.kills,1e7),best:n(st.best,1e7),accs:n(st.accs,1e5)};return{ok:true}}
 if(p==='/top'){const l=act();return{ok:true,top:l.slice(0,20).map(x=>({id:x.id,n:nm(x),e:x.e,s:x.s})),rank:u.b?0:l.indexOf(u)+1,total:l.length}}
 if(p==='/user'){const l=act();let t=null;if(b.id)t=DB.users[String(b.id)];else if(b.q)t=Object.values(DB.users).find(x=>x.un&&x.un===String(b.q).replace('@','').trim().toLowerCase());
  return t&&!t.b?{ok:true,found:true,p:pub(t,l)}:{ok:true,found:false}}
 if(p==='/ref/claim'){const mine=Object.values(DB.users).filter(x=>x.ref===id);let n=0,pending=0;
  for(const x of mine){if(x.rc)continue;if(x.s>=MIN){x.rc=1;n++}else pending++}if(n)touch();
  return{ok:true,n,pending,min:MIN,claimed:mine.filter(x=>x.rc).length}}
 if(p==='/admin/list'){if(!isAdm(u))return{ok:false};return{ok:true,list:Object.values(DB.users).sort((a,b)=>b.s-a.s).slice(0,100).map(x=>({id:x.id,n:nm(x),s:x.s,b:x.b?1:0}))}}
 if(p==='/admin/ban'){if(!isAdm(u))return{ok:false};const t=DB.users[String(b.id)];if(!t)return{ok:false};t.b=b.ban?1:0;touch();return{ok:true}}
 if(p==='/ai'){if(!KEY)return{ok:false};if(limited('ai'+id,20,36e5))return{ok:true,a:'Ты задаёшь вопросы слишком часто, попробуй через несколько минут.'};
  const c=b.ctx||{};try{return{ok:true,a:await claude(AISYS,`Игрок: ⭐${+c.coins||0}, подарков ${+c.inv||0}, уровень ${+c.lvl||1}.\nВопрос: ${String(b.q||'').slice(0,400)}`,500)}}catch(e){console.error(e.message);return{ok:false}}}
 if(p==='/hdz'){if(!KEY)return{ok:false,error:'nokey'};const m=/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(b.image||'');if(!m||b.image.length>2.6e6)return{ok:false,error:'big'};
  const H=DB.hdz;if(H.day!==day()){H.day=day();H.total=0;H.u={}}if(H.total>=HDZ_GLOBAL)return{ok:false,error:'global'};if((H.u[id]||0)>=HDZ_DAILY)return{ok:false,error:'limit'};
  if(busyH.has(id))return{ok:false,error:'busy'};busyH.add(id);
  try{const q=`Реши школьное задание с фото. Предмет: ${String(b.subject||'определи сам').slice(0,40)}. Комментарий: ${String(b.note||'нет').slice(0,300)}. Объясни по шагам и дай ответ. По-русски, обычным текстом без markdown.`;
   const text=await claude('Ты терпеливый репетитор.',[{type:'image',source:{type:'base64',media_type:m[1],data:m[2]}},{type:'text',text:q}],1800);
   H.u[id]=(H.u[id]||0)+1;H.total++;touch();return{ok:true,text,left:HDZ_DAILY-H.u[id]}}
  catch(e){console.error(e.message);return{ok:false,error:'fail'}}finally{busyH.delete(id)}}
 return{ok:false,error:'nf'}}

/* ---- HTTP ---- */
const CORS={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type,X-Init-Data','Access-Control-Allow-Methods':'POST,GET,OPTIONS'};
const IDX=[path.join(__dirname,'public','index.html'),path.join(__dirname,'index.html')].find(f=>fs.existsSync(f));
http.createServer((req,res)=>{
 const send=(c,t,o)=>{res.writeHead(c,Object.assign({'Content-Type':t},CORS,{'Cache-Control':'no-store'}));res.end(o)};
 if(req.method==='OPTIONS')return send(204,'text/plain','');
 const url=req.url.split('?')[0];
 if(req.method==='GET'){if(url==='/health')return send(200,'text/plain','ok');
  if((url==='/'||url==='/index.html')&&IDX)return send(200,'text/html; charset=utf-8',fs.readFileSync(IDX));return send(404,'text/plain','not found')}
 if(req.method==='POST'&&url.startsWith('/api/')){let d='',big=0;req.on('data',c=>{d+=c;if(d.length>4e6){big=1;req.destroy()}});
  req.on('end',async()=>{if(big)return;let b={};try{b=JSON.parse(d||'{}')}catch(e){}
   try{send(200,'application/json',JSON.stringify(await route(url.slice(4),b,req.headers)))}catch(e){console.error(e);send(500,'application/json','{"ok":false}')}});return}
 send(404,'text/plain','not found')}).listen(PORT,()=>console.log('Gift Game server on :'+PORT,TOKEN?'':'(НЕТ BOT_TOKEN!)'));

/* ---- Telegram-бот (long polling) ---- */
const tgApi=(m,b)=>fetch(`https://api.telegram.org/bot${TOKEN}/${m}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})}).then(r=>r.json());
(async()=>{if(!TOKEN||E.RUN_BOT==='0')return;
 if(PUBLIC)try{await tgApi('setChatMenuButton',{menu_button:{type:'web_app',text:'Играть',web_app:{url:PUBLIC}}})}catch(e){}
 try{await tgApi('deleteWebhook')}catch(e){}
 let off=0;for(;;){try{const r=await tgApi('getUpdates',{offset:off,timeout:25,allowed_updates:['message']});
  for(const u of r.result||[]){off=u.update_id+1;const m=u.message;
   if(m&&m.text&&m.text.startsWith('/start')&&PUBLIC)await tgApi('sendMessage',{chat_id:m.chat.id,text:'Привет! Открывай кейсы, апгрейди подарки и поднимайся в рейтинге.',reply_markup:{inline_keyboard:[[{text:'Играть',web_app:{url:PUBLIC}}]]}})}}
  catch(e){await new Promise(r=>setTimeout(r,3000))}}})();
