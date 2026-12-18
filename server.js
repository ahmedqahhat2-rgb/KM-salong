/*
 * KM Salong – bokningsserver
 * Kräver Node 22.5+ (inbyggd SQLite). Inga npm-paket behövs.
 *
 *  - Hindrar dubbelbokning (transaktion + unikt index per frisör och starttid)
 *  - SMS till ägaren vid varje bokning/avbokning (46elks)
 *  - SMS-bekräftelse + påminnelse till kunden med avbokningslänk
 *  - Kort sparas via Stripe vid bokning (ingen dragning). Avbokning senare än
 *    24 h före, eller uteblivet besök, debiteras med hela priset.
 *
 * Starta:  node server.js   (läser inställningar från .env – se README.md)
 */
'use strict';
process.env.TZ = process.env.TZ || 'Europe/Stockholm';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// ---------- inställningar ----------
(function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const ENV = {
  PORT: +(process.env.PORT || 3000),
  BASE_URL: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  OWNER_PHONE: process.env.OWNER_PHONE || CFG.ownerPhone,
  ELKS_USER: process.env.ELKS_USERNAME || '',
  ELKS_PASS: process.env.ELKS_PASSWORD || '',
  SMS_FROM: (process.env.SMS_FROM || 'KMSalong').slice(0, 11),
  STRIPE_SECRET: process.env.STRIPE_SECRET_KEY || '',
  STRIPE_PUBLISHABLE: process.env.STRIPE_PUBLISHABLE_KEY || '',
  ADMIN_KEY: process.env.ADMIN_KEY || '',
  DB_FILE: process.env.DB_FILE || path.join(__dirname, 'bokningar.db'),
};
const CARD_REQUIRED = !!ENV.STRIPE_SECRET;
const WINDOW_MS = CFG.cancelWindowHours * 3600e3;

// ---------- databas ----------
const db = new DatabaseSync(ENV.DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token TEXT UNIQUE NOT NULL,
    staff_id TEXT NOT NULL,
    service_id TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    end_ts INTEGER NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT,
    price INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'booked',      -- booked | cancelled | noshow | done
    stripe_customer TEXT,
    stripe_pm TEXT,
    fee_status TEXT,                            -- null | charged | failed | waived
    fee_ref TEXT,
    reminded INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL,
    cancelled_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_slot ON bookings(staff_id, start_ts) WHERE status = 'booked';
  CREATE INDEX IF NOT EXISTS idx_start ON bookings(start_ts);
`);

// ---------- hjälpare ----------
const svcById = id => CFG.services.find(s => s.id === id);
const staffById = id => CFG.staff.find(s => s.id === id);
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const DAYS = ['sön', 'mån', 'tis', 'ons', 'tor', 'fre', 'lör'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
const prettyWhen = ts => { const d = new Date(ts); return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} kl ${hm(d)}`; };
const localTs = (dateStr, timeStr) => {
  const [y, m, d] = dateStr.split('-').map(Number), [h, mi] = timeStr.split(':').map(Number);
  return new Date(y, m - 1, d, h, mi, 0, 0).getTime();
};

function normPhone(p) {
  let s = String(p || '').replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('0')) s = '+46' + s.slice(1);
  return /^\+\d{8,15}$/.test(s) ? s : null;
}
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);

function busy(staffId, from, to) {
  return db.prepare(`SELECT 1 FROM bookings WHERE staff_id=? AND status='booked' AND start_ts < ? AND end_ts > ? LIMIT 1`)
    .get(staffId, to, from);
}

/** Lediga starttider för en frisör ett visst datum. */
function freeSlots(staffId, dateStr, durMin) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const day = new Date(y, m - 1, d);
  if (isNaN(day) || CFG.closedDates.includes(dateStr)) return [];
  const h = CFG.hours[String(day.getDay())];
  if (!h) return [];
  const open = localTs(dateStr, h[0]), close = localTs(dateStr, h[1]);
  const earliest = Date.now() + CFG.minNoticeMin * 60e3;
  const latest = Date.now() + CFG.bookAheadDays * 864e5;
  const rows = db.prepare(`SELECT start_ts, end_ts FROM bookings WHERE staff_id=? AND status='booked' AND start_ts < ? AND end_ts > ?`)
    .all(staffId, close, open);
  const out = [];
  for (let t = open; t + durMin * 60e3 <= close; t += CFG.slotStepMin * 60e3) {
    if (t < earliest || t > latest) continue;
    const e = t + durMin * 60e3;
    if (rows.some(r => r.start_ts < e && r.end_ts > t)) continue;
    out.push(hm(new Date(t)));
  }
  return out;
}

// ---------- SMS (46elks) ----------
async function sendSms(to, message) {
  if (!/^\+\d{8,15}$/.test(to || '')) return { skipped: true };
  if (!ENV.ELKS_USER || !ENV.ELKS_PASS) { console.log(`[SMS-test] till ${to}:\n${message}\n`); return { test: true }; }
  try {
    const r = await fetch('https://api.46elks.com/a1/sms', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${ENV.ELKS_USER}:${ENV.ELKS_PASS}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ from: ENV.SMS_FROM, to, message }),
    });
    if (!r.ok) console.error('SMS misslyckades', r.status, await r.text());
    return { ok: r.ok };
  } catch (e) { console.error('SMS-fel', e); return { ok: false }; }
}

// ---------- Stripe (REST, utan SDK) ----------
function formEncode(obj, prefix, out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.push(encodeURIComponent(key) + '=' + encodeURIComponent(v));
  }
  return out.join('&');
}
async function stripe(method, url, params) {
  const r = await fetch('https://api.stripe.com/v1' + url, {
    method,
    headers: { Authorization: 'Bearer ' + ENV.STRIPE_SECRET, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: method === 'GET' ? undefined : formEncode(params || {}),
  });
  const j = await r.json();
  if (!r.ok) { const e = new Error(j.error?.message || 'Stripe-fel'); e.stripe = j.error; throw e; }
  return j;
}

/** Debitera hela bokningens pris på sparat kort (sen avbokning / uteblivet besök). */
async function chargeFee(b, reason) {
  if (!ENV.STRIPE_SECRET || !b.stripe_customer || !b.stripe_pm) return { status: 'failed', ref: 'inget kort sparat' };
  try {
    const pi = await stripe('POST', '/payment_intents', {
      amount: b.price * 100, currency: 'sek',
      customer: b.stripe_customer, payment_method: b.stripe_pm,
      off_session: 'true', confirm: 'true', 'automatic_payment_methods[enabled]': 'true', 'automatic_payment_methods[allow_redirects]': 'never',
      description: `${CFG.salonName}: ${reason} – ${svcById(b.service_id)?.name} ${prettyWhen(b.start_ts)}`,
      metadata: { booking_id: b.id, reason },
    }, );
    return { status: pi.status === 'succeeded' ? 'charged' : 'failed', ref: pi.id };
  } catch (e) {
    return { status: 'failed', ref: e.stripe?.payment_intent?.id || e.message };
  }
}

// ---------- http ----------
const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};
async function body(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 2e4) throw new Error('för stor'); }
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}
const hits = new Map();
function limited(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 10 * 60e3);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 40;
}
const isAdmin = req => ENV.ADMIN_KEY && req.headers['x-admin-key'] &&
  crypto.timingSafeEqual(Buffer.from(String(req.headers['x-admin-key']).padEnd(64)), Buffer.from(ENV.ADMIN_KEY.padEnd(64)));

const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/admin': 'admin.html', '/admin.html': 'admin.html' };

function publicBooking(b) {
  const s = svcById(b.service_id), st = staffById(b.staff_id);
  return {
    token: b.token, service: s?.name, staff: st?.name, start: b.start_ts, end: b.end_ts, when: prettyWhen(b.start_ts),
    price: b.price, status: b.status, name: b.name,
    lateCancel: b.start_ts - Date.now() < WINDOW_MS,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, ENV.BASE_URL);
  const p = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  try {
    // ----- statiska filer -----
    if (req.method === 'GET' && p === '/logo.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(path.join(__dirname, 'logo.svg')).pipe(res);
    }
    if (req.method === 'GET' && STATIC[p]) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(path.join(__dirname, STATIC[p])).pipe(res);
    }
    if (p === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nSitemap: ${ENV.BASE_URL}/sitemap.xml\n`);
    }
    if (p === '/sitemap.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${ENV.BASE_URL}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url></urlset>`);
    }
    if (!p.startsWith('/api/')) { res.writeHead(404); return res.end('Hittades inte'); }
    if (req.method === 'POST' && limited(req)) return json(res, 429, { error: 'För många försök – vänta en stund.' });

    // ----- publikt API -----
    if (req.method === 'GET' && p === '/api/config') {
      return json(res, 200, {
        live: true, cardRequired: CARD_REQUIRED, stripeKey: ENV.STRIPE_PUBLISHABLE || null,
        staff: CFG.staff, services: CFG.services, hours: CFG.hours, closedDates: CFG.closedDates,
        bookAheadDays: CFG.bookAheadDays, cancelWindowHours: CFG.cancelWindowHours,
      });
    }

    if (req.method === 'GET' && p === '/api/slots') {
      const svc = svcById(url.searchParams.get('service')), date = url.searchParams.get('date') || '';
      const staff = url.searchParams.get('staff');
      if (!svc || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: 'Ogiltig förfrågan' });
      const ids = staff === 'any' ? CFG.staff.map(s => s.id) : [staff];
      if (ids.some(id => !staffById(id))) return json(res, 400, { error: 'Okänd frisör' });
      const set = new Set(); ids.forEach(id => freeSlots(id, date, svc.min).forEach(t => set.add(t)));
      return json(res, 200, { date, slots: [...set].sort() });
    }

    // Steg 1 av 2: spara kort (SetupIntent). Kontrollerar också att tiden fortfarande är ledig.
    if (req.method === 'POST' && p === '/api/setup') {
      if (!CARD_REQUIRED) return json(res, 200, { skip: true });
      const b = await body(req);
      const phone = normPhone(b.phone), name = clean(b.name, 80), email = clean(b.email, 120);
      if (!name || !phone) return json(res, 400, { error: 'Fyll i namn och ett giltigt mobilnummer.' });
      const customer = await stripe('POST', '/customers', { name, phone, email: email || undefined, metadata: { source: 'webbokning' } });
      const si = await stripe('POST', '/setup_intents', {
        customer: customer.id, usage: 'off_session', 'automatic_payment_methods[enabled]': 'true', 'automatic_payment_methods[allow_redirects]': 'never',
        description: `${CFG.salonName} – kort för avbokningsvillkor`,
      });
      return json(res, 200, { clientSecret: si.client_secret, setupIntentId: si.id });
    }

    // Steg 2 av 2: skapa bokningen
    if (req.method === 'POST' && p === '/api/bookings') {
      const b = await body(req);
      const svc = svcById(b.serviceId);
      const phone = normPhone(b.phone), name = clean(b.name, 80), email = clean(b.email, 120);
      if (!svc || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || '') || !/^\d{2}:\d{2}$/.test(b.time || ''))
        return json(res, 400, { error: 'Ogiltig bokning.' });
      if (!name || !phone) return json(res, 400, { error: 'Fyll i namn och ett giltigt mobilnummer.' });
      if (b.acceptTerms !== true) return json(res, 400, { error: 'Du behöver godkänna avbokningsvillkoren.' });

      const start = localTs(b.date, b.time), end = start + svc.min * 60e3;
      const candidates = b.staffId === 'any' ? CFG.staff.map(s => s.id) : [b.staffId];
      if (candidates.some(id => !staffById(id))) return json(res, 400, { error: 'Okänd frisör.' });
      // Tiden måste finnas bland de genererade luckorna (öppettider, framförhållning m.m.)
      const valid = candidates.filter(id => freeSlots(id, b.date, svc.min).includes(b.time));
      if (!valid.length) return json(res, 409, { error: 'Tiden hann tyvärr bokas av någon annan. Välj en ny tid.' });

      let customer = null, pm = null;
      if (CARD_REQUIRED) {
        if (!/^seti_/.test(b.setupIntentId || '')) return json(res, 400, { error: 'Kortet behöver registreras.' });
        const si = await stripe('GET', '/setup_intents/' + encodeURIComponent(b.setupIntentId));
        if (si.status !== 'succeeded' || !si.payment_method) return json(res, 402, { error: 'Kortet kunde inte verifieras.' });
        customer = si.customer; pm = si.payment_method;
      }

      const token = crypto.randomBytes(16).toString('hex');
      let staffId = null;
      // Atomisk kontroll + insättning: ingen annan kan ta samma tid samtidigt.
      db.exec('BEGIN IMMEDIATE');
      try {
        staffId = valid.find(id => !busy(id, start, end));
        if (!staffId) { db.exec('ROLLBACK'); return json(res, 409, { error: 'Tiden hann tyvärr bokas av någon annan. Välj en ny tid.' }); }
        db.prepare(`INSERT INTO bookings (token, staff_id, service_id, start_ts, end_ts, name, phone, email, price, stripe_customer, stripe_pm, created_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(token, staffId, svc.id, start, end, name, phone, email || null, svc.price, customer, pm, Date.now());
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        if (/UNIQUE/.test(e.message)) return json(res, 409, { error: 'Tiden hann tyvärr bokas av någon annan. Välj en ny tid.' });
        throw e;
      }
      const st = staffById(staffId), when = prettyWhen(start);
      sendSms(ENV.OWNER_PHONE,
        `NY BOKNING\n${svc.name} (${svc.min} min, ${svc.price} kr)\n${when}\n${CFG.staff.length > 1 ? `Frisör: ${st.name}\n` : ''}Kund: ${name}, ${phone}`);
      sendSms(phone,
        `Hej ${name.split(' ')[0]}! Din tid hos ${CFG.salonName} är bokad: ${svc.name} ${when}${CFG.staff.length > 1 ? ` hos ${st.name}` : ''}. Stengatan 1, Oskarshamn.\n` +
        `Avboka kostnadsfritt senast ${CFG.cancelWindowHours} h innan: ${ENV.BASE_URL}/?avboka=${token}\n` +
        `Senare avbokning eller uteblivet besök debiteras ${svc.price} kr.`);
      return json(res, 201, { booking: publicBooking(db.prepare('SELECT * FROM bookings WHERE token=?').get(token)) });
    }

    let m;
    if ((m = p.match(/^\/api\/bookings\/([a-f0-9]{32})$/)) && req.method === 'GET') {
      const b = db.prepare('SELECT * FROM bookings WHERE token=?').get(m[1]);
      return b ? json(res, 200, { booking: publicBooking(b) }) : json(res, 404, { error: 'Bokningen hittades inte.' });
    }

    if ((m = p.match(/^\/api\/bookings\/([a-f0-9]{32})\/cancel$/)) && req.method === 'POST') {
      const b = db.prepare('SELECT * FROM bookings WHERE token=?').get(m[1]);
      if (!b) return json(res, 404, { error: 'Bokningen hittades inte.' });
      if (b.status !== 'booked') return json(res, 409, { error: 'Bokningen är redan avbokad.' });
      if (b.start_ts < Date.now()) return json(res, 409, { error: 'Tiden har redan passerat.' });
      const late = b.start_ts - Date.now() < WINDOW_MS;
      const body_ = await body(req);
      if (late && body_.acceptFee !== true) return json(res, 400, { error: 'Avbokningen sker inom 24 timmar och medför avgift.', lateCancel: true, fee: b.price });
      let fee = { status: null, ref: null };
      if (late) fee = await chargeFee(b, 'Sen avbokning');
      db.prepare(`UPDATE bookings SET status='cancelled', cancelled_at=?, fee_status=?, fee_ref=? WHERE id=?`)
        .run(Date.now(), fee.status, fee.ref, b.id);
      const svc = svcById(b.service_id);
      sendSms(ENV.OWNER_PHONE,
        `AVBOKNING${late ? ' (SEN)' : ''}\n${svc?.name} ${prettyWhen(b.start_ts)}${CFG.staff.length > 1 ? ` hos ${staffById(b.staff_id)?.name}` : ''}\nKund: ${b.name}, ${b.phone}` +
        (late ? `\nAvgift ${b.price} kr: ${fee.status === 'charged' ? 'DEBITERAD' : 'MISSLYCKADES – kontakta kunden'}` : '\nTiden är ledig igen.'));
      sendSms(b.phone, `Din tid ${prettyWhen(b.start_ts)} hos ${CFG.salonName} är avbokad.` +
        (late ? ` Enligt villkoren debiteras ${b.price} kr för avbokning inom ${CFG.cancelWindowHours} h.` : ' Välkommen åter!'));
      return json(res, 200, { ok: true, late, fee: late ? b.price : 0, feeStatus: fee.status });
    }

    // ----- admin -----
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return json(res, 401, { error: 'Fel lösenord.' });
      if (req.method === 'GET' && p === '/api/admin/bookings') {
        const from = url.searchParams.get('from') || ymd(new Date());
        const days = Math.min(+url.searchParams.get('days') || 7, 60);
        const a = localTs(from, '00:00'), z = a + days * 864e5;
        const rows = db.prepare('SELECT * FROM bookings WHERE start_ts >= ? AND start_ts < ? ORDER BY start_ts').all(a, z);
        return json(res, 200, {
          staff: CFG.staff,
          bookings: rows.map(b => ({
            id: b.id, when: prettyWhen(b.start_ts), start: b.start_ts, end: b.end_ts, date: ymd(new Date(b.start_ts)), time: hm(new Date(b.start_ts)),
            service: svcById(b.service_id)?.name, staff: staffById(b.staff_id)?.name, staffId: b.staff_id,
            name: b.name, phone: b.phone, email: b.email, price: b.price, status: b.status,
            fee_status: b.fee_status, card: !!b.stripe_pm,
          })),
        });
      }
      if ((m = p.match(/^\/api\/admin\/bookings\/(\d+)\/(noshow|cancel|done)$/)) && req.method === 'POST') {
        const b = db.prepare('SELECT * FROM bookings WHERE id=?').get(+m[1]);
        if (!b) return json(res, 404, { error: 'Hittades inte' });
        if (m[2] === 'noshow') {
          if (b.status === 'noshow' && b.fee_status === 'charged') return json(res, 409, { error: 'Redan debiterad.' });
          const fee = await chargeFee(b, 'Uteblivet besök');
          db.prepare(`UPDATE bookings SET status='noshow', fee_status=?, fee_ref=? WHERE id=?`).run(fee.status, fee.ref, b.id);
          if (fee.status === 'charged') sendSms(b.phone, `Du uteblev från din tid ${prettyWhen(b.start_ts)} hos ${CFG.salonName}. Enligt villkoren har ${b.price} kr debiterats.`);
          return json(res, 200, { ok: true, feeStatus: fee.status, ref: fee.ref });
        }
        if (m[2] === 'cancel') {
          db.prepare(`UPDATE bookings SET status='cancelled', cancelled_at=?, fee_status='waived' WHERE id=?`).run(Date.now(), b.id);
          sendSms(b.phone, `Tyvärr måste ${CFG.salonName} avboka din tid ${prettyWhen(b.start_ts)}. Ingen avgift tas ut. Boka ny tid på ${ENV.BASE_URL} eller ring 076-585 29 88.`);
          return json(res, 200, { ok: true });
        }
        db.prepare(`UPDATE bookings SET status='done' WHERE id=?`).run(b.id);
        return json(res, 200, { ok: true });
      }
      // Blockera tid (lunch, ledighet): bokas som en egen "bokning" utan SMS/kort
      if (req.method === 'POST' && p === '/api/admin/block') {
        const b = await body(req);
        if (!staffById(b.staffId) || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return json(res, 400, { error: 'Ogiltigt' });
        const start = localTs(b.date, b.from || '00:00'), end = localTs(b.date, b.to || '23:59');
        if (end <= start) return json(res, 400, { error: 'Sluttid måste vara efter starttid' });
        if (busy(b.staffId, start, end)) return json(res, 409, { error: 'Det finns bokningar under den tiden.' });
        db.prepare(`INSERT INTO bookings (token, staff_id, service_id, start_ts, end_ts, name, phone, price, created_at) VALUES (?,?,?,?,?,?,?,0,?)`)
          .run(crypto.randomBytes(16).toString('hex'), b.staffId, 'block', start, end, clean(b.reason, 60) || 'Blockerad', '-', Date.now());
        return json(res, 201, { ok: true });
      }
    }
    return json(res, 404, { error: 'Okänd adress' });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: e.stripe ? 'Kortet kunde inte hanteras: ' + e.message : 'Något gick fel. Ring 076-585 29 88.' });
  }
});

// ---------- påminnelse-SMS ca 26 h innan (sista chansen att avboka utan avgift) ----------
setInterval(() => {
  const now = Date.now();
  const rows = db.prepare(`SELECT * FROM bookings WHERE status='booked' AND reminded=0 AND service_id<>'block' AND start_ts BETWEEN ? AND ?`)
    .all(now + WINDOW_MS, now + WINDOW_MS + 2 * 3600e3);
  for (const b of rows) {
    db.prepare('UPDATE bookings SET reminded=1 WHERE id=?').run(b.id);
    sendSms(b.phone, `Påminnelse: ${svcById(b.service_id)?.name} hos ${CFG.salonName} ${prettyWhen(b.start_ts)}. ` +
      `Kan du inte komma? Avboka kostnadsfritt de närmaste 2 timmarna: ${ENV.BASE_URL}/?avboka=${b.token}`);
  }
}, 5 * 60e3).unref();

if (require.main === module) {
  server.listen(ENV.PORT, () => {
    console.log(`KM Salong-bokning körs på ${ENV.BASE_URL} (port ${ENV.PORT})`);
    if (!ENV.ELKS_USER) console.log('  ! 46elks saknas – SMS skrivs bara ut i loggen.');
    if (!ENV.STRIPE_SECRET) console.log('  ! Stripe saknas – kort sparas inte och avbokningsavgift kan inte dras.');
    if (!ENV.ADMIN_KEY) console.log('  ! ADMIN_KEY saknas – adminsidan är avstängd.');
  });
}
module.exports = { server, freeSlots, db };
