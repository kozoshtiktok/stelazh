import { orderHandler, settings } from './orders.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createAppServer } from './server.mjs';

const env = {
  PUBLIC_BASE_URL: 'https://shop.test',
  TELEGRAM_BOT_TOKEN: '123456789:TEST_TOKEN_FOR_LOCAL_TESTS_ONLY_12345',
  TELEGRAM_CHAT_ID: '-1001234567890', TELEGRAM_MESSAGE_THREAD_ID: '42',
};
const base = { shop_name: 'Дім плюс+', name: 'Мій лежак', price: 2499,
  variants: [], pair_off: 0, percent2: 0, percent3: 0, extra: null };

async function fixture(t, overrides = {}, accepted = true, settings = env) {
  const messages = [], requests = [];
  const send = async (url, init) => {
    requests.push({ url, init });
    messages.push(JSON.parse(init.body));
    if (typeof accepted === "function") return accepted(messages.length);
    return Response.json(accepted ? { ok: true, result: { message_id: 7 } } : { ok: false });
  };
  const server = createAppServer({ env: { ...settings }, product: { ...base, ...overrides }, send });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const get = path => fetch(origin + path, { redirect: 'error' });
  const post = (data = {}, key = randomUUID(), source = env.PUBLIC_BASE_URL) =>
    fetch(origin + '/api/orders', {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Origin: source, 'Idempotency-Key': key },
      body: JSON.stringify({ name: 'Тест', phone: '+380661234567', quantity: 2, ...data }),
    });
  return { messages, requests, get, post };
}

const priced = JSON.parse(readFileSync(new URL('./product.json', import.meta.url))).price != null;
test('Ціни Render у пропозиції, формі та заявці', { skip: !priced }, async t => {
  const { get, post, messages } = await fixture(t, {}, true,
    { ...env, PRODUCT_PRICE: '1190', PRODUCT_OLD_PRICE: '1690' });
  const html = (await (await get('/')).text()).replace(/\s/g, '');
  assert.equal(html.split('<strong>1190₴</strong><del>1690₴</del>').length - 1, 2);
  assert.ok(html.includes('<spandata-economy>Вигода500₴</span>'));
  assert.match(html, /data-price="1190"data-pair/);
  assert.match(html, /id="total">1190₴/);
  if (html.includes('id="dock"')) assert.match(html, /id="dock"hidden><strong>1190₴/);
  assert.ok((await post({ price: 1 })).ok);
  assert.match(messages[0].text.replace(/\s/g, ''), /Разом—2380грн/);
});

test('Стара ціна з конфігурації та вимкнення акції', { skip: !priced }, async t => {
  for (const value of ['', '0', '2499', '2000']) {
    const { get } = await fixture(t, { old_price: 3000 }, true, { PRODUCT_OLD_PRICE: value });
    const html = (await (await get('/index.html')).text()).replace(/\s/g, '');
    assert.match(html, /data-price="2499"/);
    assert.equal(html.includes('<del>3000₴</del>'), value === '');
    if (value) assert.doesNotMatch(html, /<del>|data-economy>Вигода/);
  }
});

test('Сервер відхиляє некоректні ціни', () => {
  for (const value of ['0', '-1', '1.5', '1000000001', 'abc'])
    assert.throws(() => createAppServer({ product: base, env: { PRODUCT_PRICE: value } }), /PRODUCT_PRICE/);
  assert.throws(() => createAppServer({ product: { ...base, pair_off: 500 },
    env: { PRODUCT_PRICE: '400' } }), /pair_off/);
});

test('Повтор тієї самої заявки передає одне повідомлення з даними магазину', async t => {
  const { post, messages } = await fixture(t);
  const id = randomUUID();
  for (let i = 0; i < 2; i++) {
    const res = await post({ product: 'Підміна' }, id);
    assert.ok(res.ok);
    assert.deepEqual(await res.json(), { ok: true, id: id.slice(0, 8) });
  }
  assert.equal(messages.length, 1);
  const msg = messages[0];
  assert.equal(String(msg.chat_id), env.TELEGRAM_CHAT_ID);
  assert.equal(String(msg.message_thread_id), '42');
  assert.match(msg.text, /Мій лежак/);
  assert.doesNotMatch(msg.text, /Підміна/);
  assert.match(msg.text.replace(/\s/g, ''), /4998/);
});

for (const [deal, total] of [
  [{ pair_off: 100 }, 7596],                 // 2499 × 3 − 100 + 199
  [{ percent2: 10, percent3: 15 }, 6571],   // round(7497 × 0.85) + 199
]) {
  test('Варіант і разове доповнення після знижки, разом ' + total, async t => {
    const { post, messages } = await fixture(t, { ...deal, variants: ['Чорний'], extra: ['сумку', 199] });
    assert.ok((await post({ quantity: 3, variant: 'Чорний', extra: 'сумку' })).ok);
    assert.match(messages[0].text, /Чорний/);
    assert.match(messages[0].text, /сумку/i);
    assert.ok(messages[0].text.replace(/\s/g, '').includes(String(total)));
  });
}

test('Неприпустимі дані та стороннє джерело не створюють повідомлень', async t => {
  const { post, messages } = await fixture(t);
  for (const data of [{ phone: '123' }, { name: ' ' }, { quantity: 0 }, { quantity: 1.5 },
                      { quantity: 100 }, { variant: 'Синій' }, { extra: 'бонус' }]) {
    assert.ok(!(await post(data)).ok);
  }
  assert.ok(!(await post({}, randomUUID(), 'https://other.test')).ok);
  assert.equal(messages.length, 0);
});

test('HTTP 200 із відповіддю Telegram ok=false не підтверджує заявку', async t => {
  const { post, messages } = await fixture(t, {}, false);
  const res = await post();
  assert.ok(messages.length > 0);
  assert.equal((await res.json()).ok, false);
});

test('Публічна сторінка відкриває форму без службових даних', async t => {
  const { get } = await fixture(t);
  const page = await get('/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-order-endpoint="\/api\/orders"/);
  assert.match(html, /data-channel="telegram"/);
  for (const value of [env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID]) assert.ok(!html.includes(value));
  for (const path of ['/.env', '/product.json', '/server.mjs']) {
    assert.ok([403, 404].includes((await get(path)).status), path);
  }
});

test('Без налаштувань Telegram діє лише перегляд', async t => {
  const { get, post, messages } = await fixture(t, {}, true, {});
  assert.match(await (await get('/')).text(), /data-order-endpoint=""/);
  assert.equal((await (await get('/api/orders/status')).json()).ready, false);
  assert.equal((await post()).status, 503);
  assert.equal(messages.length, 0);
});

test('Після збою можна повторити запит, одночасні повтори об’єднуються', async t => {
  const { post, messages } = await fixture(t, {}, async attempt => {
    if (attempt === 1) throw new Error('offline');
    await new Promise(resolve => setTimeout(resolve, 50));
    return Response.json({ ok: true, result: { message_id: 123 } });
  });
  const key = randomUUID();
  assert.equal((await post({}, key)).status, 502);
  const pair = await Promise.all([post({}, key), post({}, key)]);
  assert.ok(pair.every(response => response.status === 200));
  assert.equal((await post({ quantity: 3 }, key)).status, 409);
  assert.equal(messages.length, 2);
});

test('Пряме повідомлення в Telegram містить лише коректні мітки', async t => {
  const { post, messages } = await fixture(t);
  await post({ utm: { utm_source: 'facebook', utm_term: 'example.com', utm_medium: ['mail'], utm_content: '0981234567' } });
  assert.match(messages[0].text, /utm_source — facebook/);
  assert.doesNotMatch(messages[0].text, /utm_term|utm_medium|utm_content/);
});

test('Дім плюс+ на Render підключається з CRM без ручних змінних і не розкриває токен', async t => {
  const origin = 'https://test-shop.onrender.com';
  const settings = { ...env, PUBLIC_BASE_URL:origin, RENDER_EXTERNAL_URL:origin };
  let state = 'unlinked', sent = 0, accepted = 0, key, credentials;
  const send = async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url.startsWith('https://api.telegram.org/')) {
      sent++;
      return Response.json({ok:true,result:{message_id:sent}});
    }
    assert.ok(!JSON.stringify(options).includes(settings.TELEGRAM_BOT_TOKEN));
    assert.match(options.headers.Authorization, /^Bearer site1_[\w-]{43}$/);
    if (url === info.hub + '/api/site-status') {
      assert.equal(options.body,undefined);
      credentials = options.headers.Authorization;
      return Response.json({state});
    }
    assert.equal(url,info.hub + '/api/intake');
    assert.equal(options.headers.Authorization,credentials);
    const lead=JSON.parse(options.body);
    assert.equal(lead.request_id,key);
    assert.equal(lead.total,2499);
    accepted++;
    return Response.json({ok:true});
  };
  const server=createAppServer({env:settings,product:base,send});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const local='http://127.0.0.1:'+server.address().port;
  const info=await (await fetch(local+'/api/crm-link')).json();
  assert.equal(info.origin,origin);
  assert.match(info.fingerprint,/^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(info).includes('site1_'));
  assert.ok(!JSON.stringify(info).includes(settings.TELEGRAM_BOT_TOKEN));
  const order=async()=>{
    key=randomUUID();
    const r=await fetch(local+'/api/orders',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','Idempotency-Key':key},
      body:JSON.stringify({name:'Тест',phone:'+380670000000',quantity:1})});
    assert.equal(r.status,200);
  };
  await order();
  assert.equal(accepted,0);
  state='active';
  assert.equal((await (await fetch(local+'/api/crm-link?check=1')).json()).state,'active');
  assert.equal(sent,1);
  await order();
  assert.equal(accepted,1);
  state='paused';
  await order();
  assert.equal(accepted,1);
  assert.equal(sent,3);
});

test('Telegram підтверджує заявку до відповіді CRM, повтори CRM не дублюють повідомлення', {timeout:3000}, async () => {
  const calls=[], ids=[], delays=[];
  const key=randomUUID();
  const data={name:'Тест',phone:'+380670000000',quantity:1};
  let release;
  const offline=new Promise(resolve=>{release=resolve;});
  const send=async (url,options)=>{
    if(url.startsWith('https://api.telegram.org/')){
      calls.push('telegram');
      return Response.json({ok:true,result:{message_id:1}});
    }
    if(url.endsWith('/site-status')){
      calls.push('status');
      if(calls.length===2) return offline;
      return Response.json({state:'active'});
    }
    calls.push('crm');
    ids.push(JSON.parse(options.body).request_id);
    return Response.json({ok:ids.length>1});
  };
  const siteLink={hub:'https://test-crm.onrender.com',key:'site1_' + 'x'.repeat(43),lastState:'active'};
  const accept=orderHandler(base,settings(env),send,{siteLink},async ms=>{delays.push(ms);});
  assert.equal(await accept(key,data),200);
  assert.equal(await accept(key,data),200);
  assert.deepEqual(calls,['telegram','status']);
  release(new Response(null,{status:503}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(ids,[key,key]);
  assert.deepEqual(delays,[5000,15000]);
  assert.deepEqual(calls,['telegram','status','status','crm','status','crm']);
});

test('Помилка Telegram не підтверджує замовлення і не запускає CRM',async()=>{
  const calls=[];
  const accept=orderHandler(base,settings(env),async url=>{
    calls.push(new URL(url).hostname);
    return Response.json({ok:false});
  },{siteLink:{hub:'https://test-crm.onrender.com'}});
  assert.equal(await accept(randomUUID(),{name:'Тест',phone:'+380670000000',quantity:1}),502);
  assert.deepEqual(calls,['api.telegram.org']);
});

test('Помилкова CRM_URL не блокує Telegram',async t=>{
  const origin='https://test-shop.onrender.com';
  const {post,get,messages}=await fixture(t,{},true,{...env,PUBLIC_BASE_URL:origin,RENDER_EXTERNAL_URL:origin,CRM_URL:origin+'/bad'});
  assert.equal((await (await get('/api/crm-link')).json()).mode,'invalid');
  assert.equal((await post({utm:{utm_source:'facebook'}},randomUUID(),origin)).status,200);
  assert.equal(messages.length,1);
  assert.match(messages[0].text,/utm_source — facebook/);
});

test('Після перезапуску черга відновлює невідправлене і пам’ятає успішне',async t=>{
  const {unlinkSync,existsSync}=await import('node:fs');
  const {join}=await import('node:path');
  
  const opts={ORDER_DB_PATH:join(process.cwd(),'.order-test-'+randomUUID()+'.sqlite')};
  let calls=0;
  const make=()=>orderHandler(base,settings(env),async()=>{
    calls++;
    return Response.json({ok:calls>1,result:{message_id:1}});
  },opts);
  let handler=make();
  t.after(()=>{handler.close();if(existsSync(opts.ORDER_DB_PATH)) unlinkSync(opts.ORDER_DB_PATH);});
  const key=randomUUID(),data={name:'Тест',phone:'+380670000000',quantity:1};
  assert.equal(await handler(key,data),502);
  handler.close();
  handler=make();
  assert.equal(await handler(key,data),200);
  await new Promise(resolve=>setImmediate(resolve));
  handler.close();
  handler=make();
  assert.equal(await handler(key,data),200);
  assert.equal(await handler(key,{...data,quantity:2}),409);
  assert.equal(calls,2);
});

test('Ціни трьох стелажів, серверна перевірка моделі та суми',async t=>{
 const product=JSON.parse(readFileSync(new URL('./product.json', import.meta.url)));
 const {get,post,messages}=await fixture(t,product,true,{...env,PRODUCT_PRICE_4:'1450'});
 const page=await (await get('/')).text();
 assert.ok(page.includes('const costs = [1290,1450,1850]'));
 for(const [i,price] of [1290,1450,1850].entries()){
   assert.ok((await post({variant:product.variants[i],price:1})).ok);
   assert.ok(messages[i].text.replace(/\s/g,'').includes('Разом—'+price*2+'грн'));
 }
 assert.equal((await post({variant:'G1459'})).status,400);
 assert.equal((await post({})).status,400);
});

test('Показники відгуків з Render', async t=>{
  const {get}=await fixture(t,{},true,{REVIEW_RATING:"4,7",REVIEW_RECOMMEND_PERCENT:"93"});
  const page=await (await get('/')).text();
  assert.ok(page.includes('data-rating="4.7" data-recommend="93"'));
});
