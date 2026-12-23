import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from "node:crypto";
import { forwardLead } from "./crm-forward.mjs";

const money = amount => amount.toLocaleString("uk-UA") + " грн";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function settings(env) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chat = env.TELEGRAM_CHAT_ID?.trim();
  const topic = env.TELEGRAM_MESSAGE_THREAD_ID?.trim();
  if (!/^\d+:[\w-]+$/.test(token || "") || !/^-?[1-9]\d*$/.test(chat || "")) return null;
  if (topic && (!/^[1-9]\d*$/.test(topic) || !Number.isSafeInteger(Number(topic)))) return null;
  try {
    const url = new URL(env.PUBLIC_BASE_URL || env.RENDER_EXTERNAL_URL);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/"
        || url.search || url.hash || /(^|\.)localhost$|^127\.|^\[::1\]$/.test(url.hostname)) return null;
    return { origin: url.origin, token, chat, topic };
  } catch {
    return null;
  }
}

function campaignTags(input) {
  const result = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return result;
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    if (typeof input[key] !== "string") continue;
    const value = input[key].normalize("NFKC").trim();
    // Exclude links, addresses, phone-like sequences and control characters before truncating.
    if (!/^[\p{L}\p{N} _-]+$/u.test(value)) continue;
    if (!/^\d{15,22}$/.test(value) && /(?:\p{Nd}[ _-]*){9}/u.test(value)) continue;
    result[key] = Array.from(value).slice(0, 100).join("").trim();
  }
  return result;
}

// One server serves one product. Only server configuration determines the price.
function orderLines(item, data) {
  const name = typeof data?.name === "string" ? data.name.trim() : "";
  const { phone, quantity, variant, extra } = data || {};
  if (name.length < 2 || name.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
      || typeof phone !== "string" || !/^\+380[1-9]\d{8}$/.test(phone)
      || !Number.isInteger(quantity) || quantity < 1 || quantity > 99 || data.website) return null;
  if (item.variants.length ? !item.variants.includes(variant) : variant !== undefined) return null;
  if (extra !== undefined && (!item.extra || extra !== item.extra[0])) return null;

  const lines = ["Нова заявка · " + item.shop_name, "", "Ім’я — " + name,
    "Телефон — " + phone, "", "Товар — " + item.name];
  if (variant) lines.push("Варіант — " + variant);
  lines.push("Кількість — " + quantity + " шт.");
  if (item.price != null) {
    const rate = quantity >= 3 && item.percent3 ? item.percent3 : quantity >= 2 ? item.percent2 : 0;
    const gross = quantity * item.price;
    const subtotal = item.pair_off
      ? gross - Math.floor(quantity / 2) * item.pair_off
      : Math.round(gross * (100 - rate) / 100);
    lines.push("Ціна за одиницю — " + money(item.price));
    if (gross > subtotal) lines.push("Знижка — " + money(gross - subtotal));
    if (extra) lines.push("Додати " + extra + " · " + money(item.extra[1]));
    lines.push("Разом — " + money(subtotal + (extra ? item.extra[1] : 0)));
  } else {
    lines.push("Уточнити ціну");
  }
  for (const [key, value] of Object.entries(campaignTags(data.utm))) lines.push(key + " — " + value);
  return lines;
}

async function deliver(config, text, send) {
  try {
    const response = await send("https://api.telegram.org/bot" + config.token + "/sendMessage", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(9000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: config.chat, text, link_preview_options: { is_disabled: true },
        ...(config.topic ? { message_thread_id: Number(config.topic) } : {})
      })
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result?.ok === true && Number.isInteger(result.result?.message_id);
  } catch {
    // The request URL contains the bot token. Never log transport errors or order data.
    return false;
  }
}

function crmOrder(item,data,key) {
  const quantity=data.quantity, rate=quantity>=3 && item.percent3 ? item.percent3 : quantity>=2 ? item.percent2 : 0;
  const gross=quantity*(item.price||0);
  const subtotal=item.pair_off ? gross-Math.floor(quantity/2)*item.pair_off : Math.round(gross*(100-rate)/100);
  const source="landing-"+createHash("sha256").update(item.shop_name+"\n"+item.name).digest("hex").slice(0,12);
  const utm=Object.fromEntries(Object.entries(campaignTags(data.utm)).map(([k,v])=>[k.slice(4),v]));
  return {request_id:key,source,landing:item.name.slice(0,120),product:item.name,name:data.name.trim(),phone:data.phone,
    quantity,total:item.price==null?null:subtotal+(data.extra?item.extra[1]:0),
    details:[data.variant,data.extra].filter(Boolean).join(" · "),utm};
}
// Retry only CRM delivery, with the same request ID and a fresh status check.
async function syncCrm(env, lead, send, wait) {
  for (const delay of [0, 5000, 15000, 45000, 120000, 300000, 600000]) {
    if (delay) await wait(delay, undefined, { ref: false });
    try {
      const result = await forwardLead(env, lead, send);
      if (!result?.warning) return; // Delivered, paused or unlinked.
    } catch {
      // Never log payloads, bot tokens or transport errors.
    }
  }
  console.warn("CRM sync failed after retries. Check Telegram order", lead.request_id.slice(0, 8));
}

// A single landing process owns the queue. The SQLite file belongs on a mounted disk.
function queueStore(env) {
  const file = env.ORDER_DB_PATH?.trim();
  if (!file) return null;
  let db;
  try {
    if (!isAbsolute(file)) throw Error();
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    db = new DatabaseSync(file);
    db.exec("PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, body TEXT NOT NULL)");
    return db;
  } catch {
    try { db?.close(); } catch {}
    console.warn("Order disk unavailable. Retries are in memory only.");
    return null;
  }
}

export function orderHandler(item, config, send, env=process.env, wait=sleep) {
  const jobs = new Map();
  const running = new Map();
  const db = config && queueStore(env);
  const hash = text => createHash("sha256").update(text).digest("hex");
  const target = hash(JSON.stringify([config?.origin,config?.chat,config?.topic]));
  const crmTarget = hash(JSON.stringify([env.siteLink?.hub,env.LANDING_CRM_URL]));
  let closed = false;
  function save(job) {
    jobs.set(job.id,job);
    if (!db || closed) return;
    try {
      db.prepare("INSERT OR REPLACE INTO jobs VALUES(?,?,?)").run(job.id,job.expires,JSON.stringify(job));
    } catch { console.warn("Order disk write failed. Check Telegram",job.id.slice(0,8)); }
  }
  function clean() {
    const now = Date.now();
    for (const [id,job] of jobs) if (job.expires <= now && !running.has(id)) jobs.delete(id);
    if (!db) return;
    try { db.prepare("DELETE FROM jobs WHERE expires<=?").run(now); }
    catch { console.warn("Order cleanup failed"); }
  }
  if (db) {
    clean();
    try {
      for (const {body} of db.prepare("SELECT body FROM jobs").iterate()) {
        const job = JSON.parse(body);
        if (job.target === target) jobs.set(job.id,job);
      }
    } catch { console.warn("Could not restore all orders"); }
  }
  function finish(job) {
    job.phase = "done";
    delete job.lead;
    delete job.message;
    save(job);
  }
  function background(job) {
    if (running.has(job.id) || closed) return;
    if (!job.lead || job.crmTarget !== crmTarget || env.siteLink?.mode === "invalid") {
      finish(job);
      return;
    }
    const task = syncCrm(env,job.lead,send,wait)
      .catch(() => console.warn("CRM unavailable for Telegram order",job.id.slice(0,8)))
      .finally(() => {
        if (!closed) finish(job);
        running.delete(job.id);
      });
    running.set(job.id,task);
  }
  function telegram(job) {
    if (running.has(job.id)) return running.get(job.id);
    const task = deliver(config,job.message,send).then(sent => {
      running.delete(job.id);
      if (!sent) {
        job.failures++;
        job.next = Date.now() + Math.min(30_000 * 2 ** Math.min(job.failures-1,7),3600_000);
        save(job);
        return 502;
      }
      job.phase = "crm";
      delete job.message;
      save(job);
      background(job);
      return 200;
    });
    running.set(job.id,task);
    return task;
  }
  function resume() {
    if (closed) return;
    clean();
    let slots = 4;
    for (const job of jobs.values()) {
      if (!slots) break;
      if (running.has(job.id) || job.phase === "done") continue;
      if (job.phase === "crm") background(job);
      else if (job.next <= Date.now()) void telegram(job);
      else continue;
      slots--;
    }
  }
  const timer = config && setInterval(resume,10_000).unref();
  if (jobs.size) setImmediate(resume);
  async function accept(key,data) {
    if (!config) return 503;
    if (typeof key !== "string" || !uuid.test(key)) return 400;
    const selected=item.prices ? {...item,price:item.prices[item.variants.indexOf(data?.variant)]} : item;
    if(item.prices && !selected.price) return 400;
    const lines = orderLines(selected,data);
    if (!lines) return 400;
    const digest = hash(JSON.stringify(lines));
    const prior = jobs.get(key);
    if (prior) {
      if (prior.digest !== digest) return 409;
      return prior.phase === "telegram" ? telegram(prior) : 200;
    }
    if (jobs.size >= 5000) {
      // Do not block new customers because of old receipts.
      const receipt = Array.from(jobs.values()).find(entry => entry.phase === "done");
      if (!receipt) return 429;
      jobs.delete(receipt.id);
      try { db?.prepare("DELETE FROM jobs WHERE id=?").run(receipt.id); } catch {}
    }
    const now = Date.now();
    lines.push("",new Date(now).toLocaleString("uk-UA",{timeZone:"Europe/Kyiv"}) + " · Київ","Заявка № " + key.slice(0,8));
    let lead;
    try { lead = crmOrder(selected,data,key); }
    catch { console.warn("Could not prepare CRM order",key.slice(0,8)); }
    const job = {id:key,target,crmTarget,digest,phase:"telegram",message:lines.join("\n"),lead,
      failures:0,next:now,expires:now+86400_000};
    save(job);
    return telegram(job);
  }
  accept.close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    db?.close();
  };
  return accept;
}
