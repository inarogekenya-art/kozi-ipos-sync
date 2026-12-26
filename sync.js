// Kozi · iPOS247 → Firebase sync. Runs on GitHub Actions (free), never on Firebase (stays on the Spark plan).
// For each outlet: log in → ☰ → MANAGER → Reports → "Cashier Sales Detail" → set dates and outlet → tick the sections →
// Report → Save ▾ → Microsoft Excel File → read the file by label text → log out.  Two pulls per outlet:
//   1) 1st of the month → business date (month to date)   2) business date only (today's figure)
// Business date: runs before 06:00 Nairobi count the previous day; the 03:00 run is final and marks the day "closed".
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { parse, parseHourly } = require('./parse');

const ENV = process.env;
const URL = ENV.IPOS_URL || 'https://app.ipos247.com';
const DRY = /^(1|true|yes)$/i.test(ENV.DRY_RUN || '');
const RUN_TYPE = ENV.RUN_TYPE || 'scheduled';
const ONLY = (ENV.ONLY_OUTLET || 'both').toUpperCase();
const DEBUG_DIR = path.join(__dirname, 'debug');
fs.mkdirSync(DEBUG_DIR, { recursive: true });

const OUTLETS = [
  { key: 'JKIA', user: ENV.IPOS_JKIA_USER, pass: ENV.IPOS_JKIA_PASS, code: ENV.IPOS_JKIA_CODE, outlet: ENV.IPOS_JKIA_OUTLET || 'Kozi Suites', terminal: ENV.IPOS_JKIA_TERMINAL || '', salesCol: 'C', coversCol: 'O' },
  { key: 'WILSON', user: ENV.IPOS_WILSON_USER, pass: ENV.IPOS_WILSON_PASS, code: ENV.IPOS_WILSON_CODE, outlet: ENV.IPOS_WILSON_OUTLET || 'Kozi Wilson', terminal: ENV.IPOS_WILSON_TERMINAL || '', salesCol: 'G', coversCol: 'P' },
].filter(o => ONLY === 'BOTH' || o.key === ONLY);

// ---------------------------------------------------------------- dates in Africa/Nairobi (UTC+3, no daylight saving)
const NBO = 3 * 3600e3;
const nbo = ms => new Date(ms + NBO);
const iso = d => d.toISOString().slice(0, 10);
// the clock's business day, moved back to iPOS's day when the team has not done the day close yet (one day back at most)
function followPos(bd, pos) {
  if (!pos || pos >= bd.day) return bd;
  const prev = iso(new Date(Date.parse(bd.day + 'T00:00:00Z') - 864e5)); if (pos !== prev) return bd;
  return { ...bd, day: pos, first: pos.slice(0, 8) + '01', month: pos.slice(0, 7), closed: false, followed: true };
}
function businessDay(now = Date.now()) {
  const n = nbo(now), early = n.getUTCHours() < 6;
  const d = early ? nbo(now - 864e5) : n;
  const day = iso(d), first = day.slice(0, 8) + '01';
  return { day, first, month: day.slice(0, 7), closed: early, nairobi: n.toISOString().slice(0, 16).replace('T', ' ') };
}
const serial = isoDay => Math.round(Date.parse(isoDay + 'T00:00:00Z') / 864e5) + 25569; // Excel day number
const fmt = (isoDay, f) => { const [y, m, d] = isoDay.split('-'); const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return f.replace('yyyy', y).replace('MMM', MON[+m - 1]).replace('MM', m).replace('dd', d); };
const DATE_FMT = ENV.IPOS_DATE_FORMAT || 'dd/MMM/yyyy'; // iPOS shows dates like 01/Dec/2026

// ---------------------------------------------------------------- small helpers
// Quiet logs (the default): the public GitHub log shows only steps, "done" and errors, never names or figures.
// Everything is still kept in debug/log.txt and in Firebase (ipos_runs, the "log" field), which the public cannot read.
const QUIET = !/^(0|false|no)$/i.test(ENV.QUIET || '1');
const LOGBUF = [];
const stamp = () => `[${nbo(Date.now()).toISOString().slice(11, 19)}]`;
const line = a => a.map(x => typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch (e) { return String(x); } })()).join(' ');
const log = (...a) => { const t = stamp() + ' ' + line(a); LOGBUF.push(t); if (!QUIET) console.log(t); };
const say = (...a) => { const t = stamp() + ' ' + line(a); LOGBUF.push(t); console.log(t); };
const table = rows => { LOGBUF.push(rows.map(r => Object.values(r).join(' | ')).join('\n')); if (!QUIET) console.table(rows); };
const out = t => { LOGBUF.push(t); if (!QUIET) console.log(t); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let shotN = 0;
async function shot(page, name) { try { await page.screenshot({ path: path.join(DEBUG_DIR, `${String(++shotN).padStart(2, '0')}-${name}.png`), fullPage: true }); } catch (e) { } }
async function dumpHtml(page, name) { try { fs.writeFileSync(path.join(DEBUG_DIR, `${String(++shotN).padStart(2, '0')}-${name}.html`), await page.content()); } catch (e) { } }
const frames = page => [page.mainFrame(), ...page.frames().filter(f => f !== page.mainFrame())];
async function firstVisible(page, makers, timeout = 15000) { // try many ways to find an element, in every frame, until one is visible
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const f of frames(page)) for (const mk of makers) {
      try { const loc = mk(f).first(); if (await loc.isVisible({ timeout: 200 })) return loc; } catch (e) { }
    }
    await sleep(400);
  }
  return null;
}
async function clickText(page, re, what, timeout = 15000) {
  const loc = await firstVisible(page, [f => f.getByRole('link', { name: re }), f => f.getByRole('button', { name: re }), f => f.getByRole('menuitem', { name: re }), f => f.getByText(re)], timeout);
  if (!loc) throw new Error(`Could not find "${what}" on the page`);
  await loc.click(); log('clicked', what); await sleep(1200);
}

// ---------------------------------------------------------------- iPOS steps
async function login(page, o) {
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2000); await shot(page, `${o.key}-login-page`);
  const user = await firstVisible(page, [f => f.getByLabel(/user\s*name/i), f => f.getByPlaceholder(/user/i), f => f.locator('input[name*=user i], input[id*=user i]'), f => f.locator('input[type=text]')]);
  const pass = await firstVisible(page, [f => f.getByLabel(/password/i), f => f.locator('input[type=password]')]);
  const code = await firstVisible(page, [f => f.getByLabel(/restaurant\s*code|code/i), f => f.getByPlaceholder(/code/i), f => f.locator('input[name*=code i], input[id*=code i], input[name*=rest i], input[id*=rest i]')]);
  if (!user || !pass || !code) throw new Error('Login page: could not find the User Name / Password / Restaurant Code boxes');
  const U = String(o.user || '').trim(), P = String(o.pass || '').replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ''), C = String(o.code || '').trim();
  log(`  ${o.key} login: user ${U.length} letters, password ${P.length} letters, code ${C.length} digits`);
  await user.fill(U); await pass.fill(P); await code.fill(C);
  const btn = await firstVisible(page, [f => f.getByRole('button', { name: /log\s*in|sign\s*in|submit|continue/i }), f => f.locator('button[type=submit], input[type=submit]')], 5000);
  if (btn) await btn.click(); else await pass.press('Enter');
  for (let i = 0; i < 10 && await pass.isVisible().catch(() => false); i++) await sleep(2000); // slow logins: wait up to ~20 s
  if (await pass.isVisible().catch(() => false)) {
    await shot(page, `${o.key}-login-failed`); await dumpHtml(page, `${o.key}-login-failed`);
    const said = await page.evaluate(() => [...document.querySelectorAll('ion-toast, [role=alert], .alert, .toast, .error, .invalid-feedback, ion-text[color=danger], .text-danger')].map(e => (e.shadowRoot ? e.shadowRoot.textContent : e.textContent) || '').map(t => t.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ')).catch(() => '');
    throw new Error('Login did not go through' + (said ? ` — iPOS said: "${said.slice(0, 200)}"` : ' (wrong user name, password or restaurant code?)'));
  }
  log(o.key, 'logged in');
  await chooseTerminal(page, o);
}
// After signing in, iPOS asks for Outlet and Terminal, then "Get me In".
async function chooseTerminal(page, o) {
  const getIn = await firstVisible(page, [f => f.locator('[data-testid="terminaloutlet-btn-submit"]'), f => f.getByText(/^\s*get me in\s*$/i)], 8000);
  if (!getIn) { log('  (no Outlet/Terminal screen)'); return; }
  const want = (o.terminal || '').trim();
  const overlay = 'ion-modal, ion-popover, ion-action-sheet, ion-alert, ion-select-popover, [role=dialog], [role=listbox]';
  // Outlet: only change it when it is not already the right one
  const outBox = page.locator('[data-testid="terminaloutlet-inp-outlet"] input').first();
  const outNow = await outBox.inputValue().catch(() => '');
  if (o.outlet && outNow && !outNow.toLowerCase().includes(o.outlet.toLowerCase())) {
    await page.locator('[data-testid="terminaloutlet-inp-outlet"]').first().click(); await sleep(1500); await shot(page, `${o.key}-outlet-list`);
    const opt = await firstVisible(page, [f => f.locator(overlay).getByText(new RegExp(o.outlet, 'i'))], 5000);
    if (opt) { await opt.click(); await sleep(800); await okButton(page); log('  outlet chosen:', o.outlet); }
  } else log('  outlet:', outNow || '(empty)');
  // Terminal
  await page.locator('[data-testid="terminaloutlet-inp-terminal"]').first().click(); await sleep(1800);
  await shot(page, `${o.key}-terminal-list`);
  const names = await page.evaluate(sel => {
    const box = [...document.querySelectorAll(sel)].filter(e => e.getBoundingClientRect().height > 0).pop(); if (!box) return [];
    const items = [...box.querySelectorAll('ion-item, ion-radio, button, [role=option], [role=radio], li, .alert-radio-label, ion-label')]
      .map(e => (e.innerText || '').trim()).filter(t => t && t.length < 60 && !/^(cancel|ok|done|close|search)$/i.test(t));
    return [...new Set(items)];
  }, overlay).catch(() => []);
  log('  terminals offered: ' + JSON.stringify(names));
  const pick = want ? names.find(n => n.toLowerCase().includes(want.toLowerCase())) : (names.find(n => /^terminal\s*1$/i.test(n)) || names[0]);
  if (!pick) throw new Error('Terminal list: ' + (names.length ? `no terminal called "${want}" (offered: ${names.join(' | ')})` : 'could not read the list of terminals'));
  const opt = await firstVisible(page, [f => f.locator(overlay).getByText(pick, { exact: true }), f => f.locator(overlay).getByText(pick)], 5000);
  if (!opt) throw new Error('Terminal list: could not click "' + pick + '"');
  await opt.click(); await sleep(800); await okButton(page);
  log('  terminal chosen:', pick);
  await shot(page, `${o.key}-terminal-set`);
  await page.locator('[data-testid="terminaloutlet-btn-submit"]').first().click();
  await sleep(6000); await shot(page, `${o.key}-after-get-me-in`);
  if (await page.locator('[data-testid="terminaloutlet-btn-submit"]').first().isVisible().catch(() => false)) throw new Error('"Get me In" did not go through (is a terminal picked?)');
  log('  in: ' + page.url());
}
async function okButton(page) {
  const ok = await firstVisible(page, [f => f.locator('ion-alert button, ion-modal button, ion-popover button, [role=dialog] button').filter({ hasText: /^\s*(ok|done|select|apply)\s*$/i })], 1500);
  if (ok) { await ok.click(); await sleep(600); }
}
let reportUrl = '';
async function openReport(page, o, name = 'Cashier Sales Detail') {
  const before = page.url();
  let ok = false;
  try {
    await openMenu(page, o);
    await shot(page, `${o.key}-menu`);
    if (!(await firstVisible(page, [f => f.locator('[data-testid="sidepanel-ite-menu-reports"]'), f => f.getByText(/^\s*reports\s*$/i)], 1500)))
      await clickText(page, /^\s*manager\s*$/i, 'MANAGER', 4000).catch(() => clickHidden(page, /^manager$/, 'MANAGER'));
    // Reports has a fixed id in iPOS's menu: use it first, text only as a fallback
    const rep = page.locator('[data-testid="sidepanel-ite-menu-reports"]').first();
    if (await rep.count()) { await rep.click({ force: true, timeout: 5000 }).catch(() => rep.evaluate(e => e.click())); log('clicked Reports (menu id)'); await sleep(2500); }
    else await clickText(page, /^\s*reports?\s*$/i, 'Reports', 6000).catch(() => clickHidden(page, /^reports$/, 'Reports'));
    await shot(page, `${o.key}-reports`);
    ok = await pickReport(page, 12000, name);
  } catch (e) { log('  menu route failed: ' + e.message); }
  if (!ok) {
    // plan B: open the Reports page straight from its web address, then find the report (search box if needed)
    log('  opening the Reports page directly');
    await page.keyboard.press('Escape').catch(() => { });
    await page.goto(URL.replace(/\/$/, '') + '/pos/report', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
    await sleep(5000); await shot(page, `${o.key}-reports-direct`);
    ok = await pickReport(page, 30000, name);
  }
  if (!ok) { await dumpHtml(page, `${o.key}-reports`); throw new Error(`Could not find "${name}" on the Reports page`); }
  await sleep(2500); await shot(page, `${o.key}-report-options`);
  if (page.url() !== before) { reportUrl = page.url(); log('report page:', reportUrl); }
}
// find and click "Cashier Sales Detail" in the report list: visible link → search box → open the report groups
async function pickCashierReport(page, timeout) { return pickReport(page, timeout, 'Cashier Sales Detail'); }
async function pickReport(page, timeout, name) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const hit = await page.evaluate(name => {
      const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const want = name.toLowerCase().replace(/\s+/g, ' ');
      const el = [...document.querySelectorAll('span[title], ion-label, span, div')].find(e => (e.getAttribute('title') || e.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ') === want && e.childElementCount <= 1 && vis(e));
      if (el) { (el.closest('ion-item') || el).click(); return 'clicked'; }
      return '';
    }, name).catch(() => '');
    if (hit) { log('clicked ' + name); await sleep(1500); return true; }
    // not visible yet: type it into the report search box on the left, and open any closed report group
    await page.evaluate(() => {
      const box = [...document.querySelectorAll('ion-card-content input')].find(i => i.getBoundingClientRect().width > 0);
      if (box && box.value !== name) { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(box, name); box.dispatchEvent(new Event('input', { bubbles: true })); }
      [...document.querySelectorAll('ion-item-divider')].filter(d => /sales report|recommended/i.test(d.textContent || '') && !d.classList.contains('active-parent')).forEach(d => d.click());
    }, name).catch(() => { });
    await sleep(2000);
  }
  return false;
}
// The side menu (ORDERING / MANAGER / INVENTORY / OTHER). Opened by the icon at the top left, left of the page title.
async function openMenu(page, o) {
  const seen = async () => !!(await firstVisible(page, [f => f.getByText(/^\s*manager\s*$/i)], 1500));
  if (await seen()) return;
  // 1) the Ionic side menu, opened directly
  await page.evaluate(async () => { const m = document.querySelector('ion-menu'); if (m && m.open) { try { await m.open(); } catch (e) { } } }).catch(() => { });
  await sleep(1200); if (await seen()) { log('  menu opened (ion-menu)'); return; }
  // 2) a menu button
  const btn = await firstVisible(page, [f => f.locator('ion-menu-button, ion-menu-toggle'), f => f.getByRole('button', { name: /menu|navigation|toggle/i }), f => f.locator('[class*=hamburger], [class*=menu-toggle], .navbar-toggler, [aria-label*=menu i]')], 2500);
  if (btn) { await btn.click().catch(() => { }); await sleep(1500); if (await seen()) { log('  menu opened (button)'); return; } }
  // 3) the top-left icon: click each small clickable thing in the top-left corner until the menu shows
  const spots = await page.evaluate(() => {
    const out = [];
    for (const e of document.querySelectorAll('button, ion-button, ion-icon, svg, [role=button], img, div, span')) {
      const r = e.getBoundingClientRect();
      if (r.width >= 12 && r.width <= 80 && r.height >= 12 && r.height <= 80 && r.left < 160 && r.top < 140) out.push([Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]);
    }
    const seen = new Set(); return out.filter(([x, y]) => { const k = Math.round(x / 8) + ':' + Math.round(y / 8); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8);
  }).catch(() => []);
  for (const [x, y] of spots) {
    await page.mouse.click(x, y); await sleep(1300);
    if (await seen()) { log(`  menu opened (top-left icon at ${x},${y})`); return; }
  }
  await shot(page, `${o.key}-menu-not-found`); await dumpHtml(page, `${o.key}-menu-not-found`);
  // 4) last resort: click the hidden menu entries directly
  log('  menu did not show; trying the menu entries directly');
}
async function clickHidden(page, re, what) {
  const ok = await page.evaluate(src => { const re = new RegExp(src, 'i');
    const el = [...document.querySelectorAll('ion-item, ion-label, a, button, div, span, p')].find(e => re.test((e.textContent || '').trim()) && e.children.length <= 3);
    if (!el) return false; (el.closest('ion-item, a, button, [role=button]') || el).click(); return true; }, re.source).catch(() => false);
  if (!ok) throw new Error(`Could not find "${what}" on the page`);
  log('clicked (hidden)', what); await sleep(1500);
}
async function findDates(page, timeout = 10000) { // the From / To date boxes
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const f of frames(page)) {
      const idx = await f.evaluate(() => {
        const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
        const lab = e => { let t = (e.labels && e.labels[0] && e.labels[0].innerText) || e.placeholder || e.name || e.id || '';
          let p = e.parentElement; for (let k = 0; k < 3 && p && t.length < 2; k++, p = p.parentElement) t = p.innerText || '';
          const prev = e.closest('td, div') && e.closest('td, div').previousElementSibling; return (t + ' ' + (prev ? prev.innerText : '')).toLowerCase(); };
        const ins = [...document.querySelectorAll('input')].filter(e => vis(e) && !/checkbox|radio|hidden|button|submit/.test(e.type));
        const dated = ins.filter(e => /^\d{1,2}[\/\-. ][A-Za-z]{3,9}[\/\-. ]\d{4}$|^\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}$/.test((e.value || e.placeholder || '').trim()));
        if (dated.length >= 2) { ins.forEach((e, i) => e.setAttribute('data-kz', String(i))); return [ins.indexOf(dated[0]), ins.indexOf(dated[1])]; }
        const from = ins.findIndex(e => /from|start/.test(lab(e)) || /date/.test(e.type) || /date/i.test(e.name + e.id + e.className));
        const to = ins.findIndex((e, i) => i > from && (/\bto\b|end/.test(lab(e)) || /date/.test(e.type) || /date/i.test(e.name + e.id + e.className)));
        ins.forEach((e, i) => e.setAttribute('data-kz', String(i)));
        return from >= 0 && to >= 0 ? [from, to] : null;
      }).catch(() => null);
      if (idx) return { f, from: f.locator(`input[data-kz="${idx[0]}"]`), to: f.locator(`input[data-kz="${idx[1]}"]`) };
    }
    await sleep(500);
  }
  return null;
}
async function setDate(loc, isoDay) {
  const type = await loc.getAttribute('type');
  if (type === 'date') { await loc.fill(isoDay); return; }
  const text = fmt(isoDay, DATE_FMT);
  const before = await loc.inputValue().catch(() => '');
  if (before.trim().toLowerCase() === text.toLowerCase()) { log(`  date already ${text}`); return; }
  await loc.click(); await sleep(300);
  await loc.press('Control+A').catch(() => { }); await loc.press('Backspace').catch(() => { });
  await loc.type(text, { delay: 60 }); await sleep(300); await loc.press('Enter').catch(() => { }); await sleep(600);
  const got = await loc.inputValue().catch(() => '');
  log(`  date box: "${before}" → "${got}" (wanted ${text})`);
}
const TICK = ['Category', 'Sub Category', 'Menu item', 'Tax', 'Extra charge', 'Discount', 'Payment', 'Business Source', 'Waiter Wise Sales', 'User Wise Sales'];
const UNTICK = ['Order type', 'Show Taxable value of Sales', 'Include No Charge', 'Expense/Income Voucher'];
async function setTick(page, label, on) {
  for (const f of frames(page)) {
    const ok = await f.evaluate(([label, on]) => {
      const norm = s => (s || '').replace(/\s+/g, ' ').trim().toLowerCase(), want = norm(label);
      const boxes = [...document.querySelectorAll('input[type=checkbox]')];
      const text = b => norm((b.closest('label') && b.closest('label').innerText) || (b.labels && b.labels[0] && b.labels[0].innerText) || (b.parentElement && b.parentElement.parentElement && b.parentElement.parentElement.innerText) || (b.parentElement && b.parentElement.innerText) || (b.nextSibling && b.nextSibling.textContent));
      const b = boxes.find(x => text(x) === want) || boxes.find(x => text(x).startsWith(want));
      if (!b) return null;
      if (b.checked !== on) (b.closest('label') || b).click();
      return b.checked === on;
    }, [label, on]).catch(() => null);
    if (ok !== null) { if (!ok) log(`  note: could not set "${label}"`); return ok; }
  }
  log(`  note: no tick box called "${label}"`); return false;
}
async function setOutlet(page, name) {
  for (const f of frames(page)) {
    const done = await f.evaluate(name => {
      const n = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
      for (const s of document.querySelectorAll('select')) { const o = [...s.options].find(o => n(o.text).includes(n(name))); if (o) { s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); return o.text; } }
      return null;
    }, name).catch(() => null);
    if (done) { log('  outlet:', done); return; }
  }
  // a custom drop-down: open the Outlet box and pick the option
  const box = await firstVisible(page, [f => f.getByLabel(/outlet/i), f => f.getByText(/^\s*outlet\s*:?\s*$/i)], 4000);
  if (box) { await box.click(); await sleep(800); const opt = await firstVisible(page, [f => f.getByRole('option', { name: new RegExp(name, 'i') }), f => f.getByText(new RegExp('^\\s*' + name + '\\s*$', 'i'))], 4000); if (opt) { await opt.click(); log('  outlet:', name); return; } }
  log(`  note: outlet "${name}" not found: leaving the outlet box as it is`);
}
async function exportExcel(page, o, label) {
  const ctx = page.context();
  const popup = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
  await clickText(page, /^\s*report\s*$/i, 'Report button');
  const pop = await popup; const view = pop || page; if (pop) await pop.waitForLoadState('domcontentloaded').catch(() => { });
  await sleep(6000); await shot(view, `${o.key}-${label}-viewer`);
  const save = await firstVisible(view, [f => f.getByRole('button', { name: /^\s*save/i }), f => f.getByTitle(/^save/i), f => f.getByText(/^\s*save\s*▾?\s*$/i), f => f.locator('[title*=Save i], [aria-label*=Save i]')], 30000);
  if (!save) { await dumpHtml(view, `${o.key}-${label}-viewer`); throw new Error('Report viewer: could not find the Save button'); }
  await save.click(); await sleep(1200); await shot(view, `${o.key}-${label}-save-menu`);
  const dl = view.waitForEvent('download', { timeout: 60000 });
  const xls = await firstVisible(view, [f => f.getByText(/microsoft\s*excel\s*file/i), f => f.getByRole('menuitem', { name: /excel/i }), f => f.getByText(/^\s*excel/i)], 10000);
  if (!xls) throw new Error('Report viewer: no "Microsoft Excel File" in the Save menu');
  await xls.click(); log('  clicked Microsoft Excel File'); await sleep(2500); await shot(view, `${o.key}-${label}-export-settings`);
  // the "Export Settings" dialog (Stimulsoft): its OK is often a plain <div>/<td> with the text "OK", not a real button
  let okBtn = await firstVisible(view, [f => f.getByRole('button', { name: /^\s*ok\s*$/i }), f => f.getByText(/^\s*ok\s*$/i), f => f.locator('text=/^\\s*OK\\s*$/')], 12000);
  if (okBtn) { await okBtn.click({ force: true }).catch(() => { }); log('  clicked OK on Export Settings'); }
  else {
    const hit = await view.evaluate(() => { const el = [...document.querySelectorAll('*')].reverse().find(e => e.childElementCount === 0 && /^\s*ok\s*$/i.test(e.textContent || '') && e.getBoundingClientRect().height > 0); if (el) { (el.closest('button,[role=button],td,div') || el).click(); return true; } return false; }).catch(() => false);
    log(hit ? '  clicked OK (by text)' : '  no OK button found, pressing Enter'); if (!hit) await view.keyboard.press('Enter').catch(() => { });
  }
  let d = await Promise.race([dl, sleep(25000).then(() => null)]);
  if (!d) { await shot(view, `${o.key}-${label}-no-download`); await dumpHtml(view, `${o.key}-${label}-no-download`); log('  no download yet, trying Enter once more'); await view.keyboard.press('Enter').catch(() => { }); d = await dl; } const file = path.join(DEBUG_DIR, `${o.key}-${label}.${(d.suggestedFilename().split('.').pop() || 'xlsx')}`);
  await d.saveAs(file); log('  downloaded', path.basename(file));
  if (pop) await pop.close().catch(() => { });
  return fs.readFileSync(file);
}
// ---- the Cashier Sales Detail options page (seen 18 Dec 2026): Date = two buttons showing 18/Dec/2026, Outlet = a combobox,
//      tick boxes have ids (includeCategory, include_waitersales, …), and "Report" / "Print" / "Reset" at the bottom.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// iPOS shows dates in the outlet's own format: JKIA 01/Dec/2026, Wilson 18-12-2026. Work out which, per page.
const DATE_FORMS = [['dd/MMM/yyyy', '^\\d{1,2}/[A-Za-z]{3}/\\d{4}$'], ['dd-MMM-yyyy', '^\\d{1,2}-[A-Za-z]{3}-\\d{4}$'], ['dd-MM-yyyy', '^\\d{1,2}-\\d{1,2}-\\d{4}$'], ['dd/MM/yyyy', '^\\d{1,2}/\\d{1,2}/\\d{4}$'], ['yyyy-MM-dd', '^\\d{4}-\\d{2}-\\d{2}$']];
let pageDateFmt = 'dd/MMM/yyyy';
const POSDATE = {}; // outlet -> the business date iPOS is on (ISO)
function isoFromPage(t, f) { // '27/Dec/2026' in format f -> '2026-12-27'
  const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const p = String(t).split(/[\/\-. ]/), k = f.split(/[\/\-. ]/); if (p.length !== 3 || k.length !== 3) return null;
  let y, m, d; k.forEach((x, i) => { if (x === 'yyyy') y = +p[i]; else if (x === 'MMM') m = MON.indexOf(p[i].slice(0, 3).toLowerCase()) + 1; else if (x === 'MM') m = +p[i]; else if (x === 'dd') d = +p[i]; });
  if (!(y > 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
async function dateButtons(page) {
  const res = await page.evaluate(forms => {
    const btns = [...document.querySelectorAll('button')].filter(b => b.getBoundingClientRect().height > 0);
    for (const [f, src] of forms) {
      const re = new RegExp(src); const hit = btns.filter(b => re.test((b.innerText || '').trim()));
      if (hit.length >= 2) { hit.forEach((b, i) => b.setAttribute('data-kzd', String(i))); return f; }
    }
    return null;
  }, DATE_FORMS).catch(() => null);
  if (!res) return null;
  pageDateFmt = res;
  return [page.locator('button[data-kzd="0"]'), page.locator('button[data-kzd="1"]')];
}
async function pickDate(page, btn, isoDay, which) {
  const want = fmt(isoDay, pageDateFmt);
  const now = ((await btn.innerText().catch(() => '')) || '').trim();
  if (now.toLowerCase() === want.toLowerCase()) { log(`  ${which} date already ${want}`); return; }
  await btn.click(); await sleep(900);
  // a) the box turned into a text box: type the date
  const typed = await page.evaluate(() => { const a = document.activeElement; return !!(a && a.tagName === 'INPUT'); }).catch(() => false);
  if (typed) {
    await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace');
    await page.keyboard.type(want, { delay: 50 }); await page.keyboard.press('Enter'); await sleep(800);
  } else {
    // b) use the calendar: go to the right month, then click the day
    const [y, m, d] = isoDay.split('-').map(Number), title = `${MONTHS[m - 1]} ${y}`;
    for (let i = 0; i < 24; i++) {
      const head = await page.evaluate(() => { const t = [...document.querySelectorAll('div, span, h1, h2, h3, h4, button')].map(e => (e.childElementCount === 0 ? (e.innerText || '').trim() : '')).find(t => /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{4}$/.test(t)); return t || ''; });
      if (!head) break;
      if (head === title) break;
      const [hm, hy] = [MONTHS.indexOf(head.split(' ')[0]) + 1, +head.split(' ')[1]];
      const back = hy * 12 + hm > y * 12 + m;
      const arrow = await firstVisible(page, [f => f.getByRole('button', { name: back ? /^(‹|<|previous|prev)/i : /^(›|>|next)/i }), f => f.getByText(back ? /^\s*[‹<]\s*$/ : /^\s*[›>]\s*$/)], 2000);
      if (!arrow) { log('  calendar: no month arrow'); break; }
      await arrow.click(); await sleep(400);
    }
    const ok = await page.evaluate(day => {
      const cells = [...document.querySelectorAll('button, td, div, span')].filter(e => e.childElementCount === 0 && /^\d{1,2}$/.test((e.innerText || '').trim()) && e.getBoundingClientRect().height > 0 && e.getBoundingClientRect().height < 60);
      const first = cells.findIndex(e => e.innerText.trim() === '1');
      const hit = cells.slice(first < 0 ? 0 : first).find(e => +e.innerText.trim() === day);
      if (!hit) return false; (hit.closest('button, td, [role=gridcell]') || hit).click(); return true;
    }, d);
    if (!ok) throw new Error(`Calendar: could not click day ${d}`);
    await sleep(700);
  }
  await page.keyboard.press('Escape').catch(() => { }); await sleep(300);
}
async function setDates(page, o, from, to) {
  let b = await dateButtons(page);
  for (let i = 0; i < 15 && !b; i++) { await sleep(2000); b = await dateButtons(page); } // slow outlets: wait up to ~30 s for the form to draw
  // iPOS opens the form on its own business date. It stays on yesterday until the team does the day close, so this tells us
  // whether yesterday is closed (Manuel, 27 Dec: the supervisor's morning brief waits for the day close).
  if (b && !POSDATE[o.key]) { try { const t = (await b[1].innerText()).trim(); const iso = isoFromPage(t, pageDateFmt); if (iso) { POSDATE[o.key] = iso; log(`  iPOS business date (as the form opens): ${iso}`); } } catch (e) { } }
  if (!b) {
    const seen = await page.evaluate(() => [...document.querySelectorAll('button, input, span')].map(e => (e.value || e.innerText || '').trim()).filter(t => /\d{1,4}[\/\-. ]\w{1,3}[\/\-. ]\d{2,4}/.test(t)).slice(0, 8)).catch(() => []);
    log('  date-like text on the page: ' + (seen.length ? seen.join(' | ') : 'none'));
  }
  if (!b) { await dumpHtml(page, `${o.key}-options`); throw new Error('Report options: could not find the two date boxes'); }
  await pickDate(page, b[0], from, 'from');
  let b2 = await dateButtons(page); await pickDate(page, (b2 || b)[1], to, 'to');
  b2 = await dateButtons(page);
  const shown = b2 ? [await b2[0].innerText(), await b2[1].innerText()].map(t => t.trim()) : [];
  log(`  dates now: ${shown.join(' → ')} (wanted ${fmt(from, pageDateFmt)} → ${fmt(to, pageDateFmt)}, format ${pageDateFmt})`);
  if (shown.length === 2 && (shown[0].toLowerCase() !== fmt(from, pageDateFmt).toLowerCase() || shown[1].toLowerCase() !== fmt(to, pageDateFmt).toLowerCase())) {
    await shot(page, `${o.key}-dates-wrong`); throw new Error(`Report options: the dates show ${shown.join(' → ')}, not the ones asked for`);
  }
}
async function setOutletBox(page, o) {
  const cur = await page.evaluate(() => {
    const lab = [...document.querySelectorAll('label')].find(l => /^\s*outlet/i.test(l.innerText || ''));
    const box = lab && lab.parentElement && lab.parentElement.querySelector('[role=combobox]');
    if (box) box.setAttribute('data-kzo', '1');
    return box ? (box.getAttribute('title') || box.innerText || '').trim() : null;
  }).catch(() => null);
  if (cur === null) { log('  no Outlet box (left as it is)'); return; }
  if (cur.toLowerCase().includes(o.outlet.toLowerCase())) { log('  outlet: ' + cur); return; }
  await page.locator('[data-kzo="1"]').click(); await sleep(800);
  const opt = await firstVisible(page, [f => f.getByRole('option', { name: new RegExp(o.outlet, 'i') }), f => f.locator('[role=listbox]').getByText(new RegExp(o.outlet, 'i'))], 4000);
  if (!opt) throw new Error(`Report options: outlet "${o.outlet}" is not in the Outlet list (it shows "${cur}")`);
  await opt.click(); await sleep(600); log('  outlet chosen: ' + o.outlet);
}
const TICK_IDS = { includeCategory: 1, includeSubCategory: 1, includeMenuitem: 1, tax: 1, charge: 1, discount: 1, payment: 1, include_businessource: 1, include_waitersales: 1, include_usersales: 1,
  includeOrdertype: 0, showTaxableValueOfSales: 0, includeNoCharge: 0, includeMiscellaneous: 0 };
async function setTicks(page) {
  const res = await page.evaluate(want => {
    const out = {};
    for (const [id, on] of Object.entries(want)) { const b = document.getElementById(id); if (!b) { out[id] = 'missing'; continue; } if (b.checked !== !!on) (b.closest('label') || b).click(); out[id] = b.checked === !!on ? 'ok' : 'not set'; }
    return out;
  }, TICK_IDS).catch(() => ({}));
  const bad = Object.entries(res).filter(([, v]) => v !== 'ok');
  if (bad.length) { log('  tick boxes by id: ' + JSON.stringify(res) + ' → trying by name'); for (const t of TICK) await setTick(page, t, true); for (const t of UNTICK) await setTick(page, t, false); }
  else log('  tick boxes set (10 ticked, 4 left empty)');
}
// ---- the User box on the options page: a drop-down with its own search box, full names such as "Jackline akech" (22 Dec 2026)
const OPT_SEL = '[role=option], .ng-option, .ant-select-item-option, li.select2-results__option, .dropdown-item, mat-option';
async function userBox(page) {
  for (let i = 0; i < 10; i++) {
    const ok = await page.evaluate(() => {
      document.querySelectorAll('[data-kzu]').forEach(e => e.removeAttribute('data-kzu'));
      const lab = [...document.querySelectorAll('label, span, div, p')].find(l => l.childElementCount === 0 && /^\s*user\s*\*?\s*$/i.test(l.innerText || '') && l.getBoundingClientRect().height > 0);
      let box = null;
      for (let p = lab && lab.parentElement, k = 0; p && k < 4 && !box; p = p.parentElement, k++) box = p.querySelector('[role=combobox], ng-select, .ng-select, .ant-select, mat-select, select');
      if (box) box.setAttribute('data-kzu', '1');
      return !!box;
    }).catch(() => false);
    if (ok) return page.locator('[data-kzu="1"]').first();
    await sleep(1500);
  }
  return null;
}
// is this name now shown in the User box? (the box itself may be an empty input, so look at it and a few levels up)
const userShows = (page, name) => page.locator('[data-kzu="1"]').first().evaluate((e, n) => {
  n = n.toLowerCase(); const t = x => ((x.getAttribute && x.getAttribute('title')) || '') + ' ' + (x.innerText || '') + ' ' + (x.value || '');
  for (let p = e, k = 0; p && k < 4; p = p.parentElement, k++) if (t(p).toLowerCase().includes(n)) return true;
  return false;
}, name).catch(() => false);
async function userNames(page) { // every name in the User drop-down (the list scrolls, so read it while scrolling)
  const box = await userBox(page); if (!box) throw new Error('Report options: no User box');
  await box.click(); await sleep(1000);
  const names = new Set();
  for (let i = 0; i < 60; i++) {
    const r = await page.evaluate(sel => {
      const opts = [...document.querySelectorAll(sel)].filter(e => e.getBoundingClientRect().height > 0);
      const txt = opts.map(e => (e.innerText || '').trim()).filter(Boolean);
      let sc = opts[0] && opts[0].parentElement; while (sc && sc.scrollHeight <= sc.clientHeight + 2) sc = sc.parentElement;
      let more = false;
      if (sc && sc !== document.body && sc !== document.documentElement && sc !== document.scrollingElement) { const b = sc.scrollTop; sc.scrollTop = b + Math.max(40, sc.clientHeight * 0.7); more = sc.scrollTop > b; }
      return { txt, more };
    }, OPT_SEL).catch(() => ({ txt: [], more: false }));
    r.txt.forEach(t => names.add(t)); if (!r.more) break; await sleep(300);
  }
  await page.keyboard.press('Escape').catch(() => { }); await sleep(400);
  return [...names];
}
async function setUser(page, name) {
  const box = await userBox(page); if (!box) throw new Error('Report options: no User box');
  await box.click(); await sleep(800);
  const inp = await firstVisible(page, [f => f.locator('.ng-dropdown-panel input, [role=listbox] input, .ant-select-dropdown input, .select2-search__field, .dropdown-menu input'), f => f.locator('input:focus')], 2500);
  if (inp) { await inp.fill('').catch(() => { }); await inp.type(name, { delay: 40 }); } else await page.keyboard.type(name, { delay: 40 });
  await sleep(1000);
  const clicked = await page.evaluate(([sel, n]) => {
    const opts = [...document.querySelectorAll(sel)].filter(e => e.getBoundingClientRect().height > 0);
    const hit = opts.find(e => (e.innerText || '').trim().toLowerCase() === n.toLowerCase());
    if (!hit) return false; hit.scrollIntoView({ block: 'nearest' }); hit.click(); return true;
  }, [OPT_SEL, name]).catch(() => false);
  if (!clicked) { await page.keyboard.press('Escape').catch(() => { }); throw new Error(`"${name}" is not in the User list`); }
  await sleep(700); await page.keyboard.press('Escape').catch(() => { }); await sleep(300);
  await userBox(page);
  if (!(await userShows(page, name))) throw new Error(`the User box does not show "${name}" after picking it`);
}
async function runReport(page, o, from, to, label, user) {
  await openReport(page, o);
  await setDates(page, o, from, to);
  await setOutletBox(page, o);
  if (user) await setUser(page, user); // team reports (mtd, day) always run first, on a fresh page, before any User is picked

  await setTicks(page);
  await shot(page, `${o.key}-${label}-options-set`);
  const buf = await exportExcel(page, o, label);
  const r = parse(buf, m => log('  ' + m));
  r.notes.forEach(n => log('  ' + n));
  return r;
}
async function hourly(page, o, from, to, label) {
  await openReport(page, o, 'Hourly Sales');
  await setDates(page, o, from, to);
  await setOutletBox(page, o);
  const nc = await page.evaluate(() => { const b = document.getElementById('includeNoCharge'); if (!b) return 'none'; if (b.checked) (b.closest('label') || b).click(); return b.checked ? 'still ticked' : 'unticked'; }).catch(() => 'none');
  if (nc === 'none') await setTick(page, 'Include No Charge', false).catch(() => { }); else log('  Include No Charge: ' + nc);
  await shot(page, `${o.key}-${label}-options-set`);
  const buf = await exportExcel(page, o, label);
  const r = parseHourly(buf); r.notes.forEach(n => log('  ' + n));
  if (!r.lines) throw new Error('Hourly Sales: no hour lines in the export');
  return r;
}
async function logout(page) {
  try {
    const b = await firstVisible(page, [f => f.getByRole('link', { name: /log\s*out|sign\s*out/i }), f => f.getByRole('button', { name: /log\s*out|sign\s*out/i }), f => f.getByText(/^\s*(log\s*out|logout|sign\s*out)\s*$/i)], 4000);
    if (!b) { const burger = await firstVisible(page, [f => f.locator('[class*=hamburger], .navbar-toggler, i.fa-bars, [aria-label*=menu i]')], 3000); if (burger) { await burger.click(); await sleep(800); } }
    const b2 = b || await firstVisible(page, [f => f.getByText(/^\s*(log\s*out|logout|sign\s*out)\s*$/i)], 4000);
    if (b2) { await b2.click(); await sleep(1500); log('  logged out'); }
  } catch (e) { log('  logout skipped:', e.message); }
}

// ---------------------------------------------------------------- Firestore
let db = null, admin = null;
function fire() {
  if (DRY || db) return db;
  admin = require('firebase-admin');
  const sa = JSON.parse(ENV.FIREBASE_SERVICE_ACCOUNT || '{}');
  if (!sa.project_id) throw new Error('The FIREBASE_SERVICE_ACCOUNT secret is missing or not the JSON key');
  admin.initializeApp({ credential: admin.credential.cert(sa) });
  db = admin.firestore(); return db;
}
const SALES_SHEET = { idx: 7, name: 'SALES & OCCUPANCY' }, COVERS_SHEET = { idx: 1, name: 'CURRENT VS EXPECTED' }; // sheet positions in the board (new sheets are only ever added at the end)
const ROW0 = 5, SER0 = 46235; // row 5 = 1 Aug 2026 on both sheets
async function putCell(sheet, col, row, value, outlet, onlyEmpty = false) {
  const id = `s${sheet.idx}_b${Math.floor((row - 1) / 25)}`, a = col + row, ref = db.doc('cells/' + id);
  const snap = await ref.get(); const cur = snap.exists && snap.data().c && snap.data().c[a];
  if (onlyEmpty && cur && cur.v !== null && cur.v !== '' && cur.v !== undefined) return 'kept';
  if (cur && cur.k === 'n' && Math.abs(cur.v - value) < 0.005) return false;
  const now = Date.now();
  await ref.set({ sheet: sheet.name, c: { [a]: { k: 'n', v: value, by: 'ipos-sync', at: now } } }, { merge: true });
  const day = 'd' + iso(new Date(now + NBO)).replace(/-/g, '');
  await db.doc('log/' + day).set({ day, e: { [now.toString(36) + Math.random().toString(36).slice(2, 7)]: { s: sheet.idx, a, sh: sheet.name, o: cur ? { k: cur.k, v: cur.v } : { k: 'o', v: null }, n: { k: 'n', v: value }, by: 'ipos-sync (' + outlet + ')', at: now } } }, { merge: true });
  return true;
}
async function save(o, bd, mtd, today, hours) {
  const at = admin.firestore.FieldValue.serverTimestamp();
  const pick = r => ({ sales: r.sales, covers: r.covers, spc: r.spc, waiters: r.waiters, frontOffice: r.frontOffice || null, notAssigned: r.notAssigned || null, source: r.source || '' });
  const items = Array.isArray(today.items) ? today.items.slice(0, 800) : [];
  const hr = h => h ? { hours: h.hours, meals: h.meals } : {};
  await db.doc(`ipos/${o.key}_MTD_${bd.month}`).set({ outlet: o.key, kind: 'mtd', month: bd.month, from: bd.first, to: bd.day, ...pick(mtd), ...hr(hours && hours.mtd), pulledAt: at, runType: RUN_TYPE, status: bd.closed ? 'closed' : 'live' }, hours ? {} : { merge: true }); // the final pull after a day close keeps that day's hours
  await db.doc(`ipos/${o.key}_${bd.day}`).set({ outlet: o.key, kind: 'day', month: bd.month, date: bd.day, ...pick(today), ...hr(hours && hours.day), items, pulledAt: at, runType: RUN_TYPE, status: bd.closed ? 'closed' : 'live' }, hours ? {} : { merge: true }); // the final pull after a day close keeps that day's hours
  // the item names seen on the till (for the upsell drop-down)
  try {
    const ref = db.doc(`ipos_items/${o.key}`), cur = await ref.get();
    const names = new Set((cur.exists && cur.data().names) || []); for (const it of items) if (it.name) names.add(it.name);
    if (items.length) await ref.set({ names: [...names].sort((a, b) => a.localeCompare(b)).slice(0, 1500), at: Date.now() });
  } catch (e) { log('  item list not saved: ' + e.message); }
  const row = ROW0 + serial(bd.day) - SER0;
  if (row >= 5 && row <= 522) {
    const a = await putCell(SALES_SHEET, o.salesCol, row, today.sales, o.key);
    const b = today.covers != null ? await putCell(COVERS_SHEET, o.coversCol, row, today.covers, o.key) : false;
    log(`  board: SALES & OCCUPANCY ${o.salesCol}${row} ${a ? 'updated' : 'unchanged'} · CURRENT VS EXPECTED ${o.coversCol}${row} ${b ? 'updated' : 'unchanged'}`);
  } else log(`  board: ${bd.day} is outside the board's date rows (1 Aug 2026 – 31 Dec 2027): figures kept in ipos/ only`);
}
async function record(o, bd, ok, err, extra = {}) {
  if (DRY) return;
  const at = admin.firestore.FieldValue.serverTimestamp(), now = admin.firestore.Timestamp.now();
  await db.collection('ipos_runs').add({ at, outlet: o.key, ok, error: err ? String(err).slice(0, 500) : '', runType: RUN_TYPE, date: bd.day, ...extra, log: LOGBUF.join('\n').slice(-40000) });
  const m = ok ? { lastOk: now, lastDate: bd.day, sales: extra.sales ?? null, covers: extra.covers ?? null } : { lastFail: now, lastError: String(err).slice(0, 300) };
  if (POSDATE[o.key]) { m.posDate = POSDATE[o.key]; m.posDateAt = now; } // the iPOS business date seen this run (day close)
  if (ok) m.followed = !!bd.followed; // true = the day was still open in iPOS, so it needs one last pull once it closes
  await db.doc('meta/ipos').set({ [o.key]: m, lastRunAt: now, lastRunType: RUN_TYPE }, { merge: true });
}


// ---- backfill: fill the missing days of this month (1st → yesterday), one day report each.
//      run type "backfill" fills only days that are empty on the board; "backfill-all" overwrites every day with iPOS.
async function backfill(browser, bd, all) {
  const days = []; for (let d = bd.first; d < bd.day; d = iso(new Date(Date.parse(d + 'T00:00:00Z') + 86400000))) days.push(d);
  log(`Backfill ${bd.first} → ${days[days.length - 1] || '-'} (${days.length} days) · ${all ? 'overwrite every day' : 'only days still empty on the board'}`);
  for (const o of OUTLETS) {
    if (!o.user || !o.pass || !o.code) { say(`${o.key}: skipped (its GitHub secrets are not set yet)`); continue; }
    const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 900 }, timezoneId: 'Africa/Nairobi', locale: 'en-GB' });
    const page = await ctx.newPage(); page.setDefaultTimeout(30000);
    const rows = [];
    try {
      await login(page, o);
      for (const day of days) {
        let r = null;
        for (let t = 1; t <= 2 && !r; t++) { try { r = await runReport(page, o, day, day, 'bf-' + day); } catch (e) { log(`  ${day}: try ${t} failed: ${e.message}`); reportUrl = ''; } }
        if (!r) { rows.push({ day, sales: 'FAILED' }); continue; }
        let a = '-', b = '-';
        if (!DRY) {
          await db.doc(`ipos/${o.key}_${day}`).set({ outlet: o.key, kind: 'day', month: bd.month, date: day, sales: r.sales, covers: r.covers, spc: r.spc, waiters: r.waiters, frontOffice: r.frontOffice || null, notAssigned: r.notAssigned || null, source: r.source || '', pulledAt: admin.firestore.FieldValue.serverTimestamp(), runType: 'backfill', status: 'closed' });
          const row = ROW0 + serial(day) - SER0;
          if (row >= 5 && row <= 522) {
            a = await putCell(SALES_SHEET, o.salesCol, row, r.sales, o.key, !all);
            b = r.covers != null ? await putCell(COVERS_SHEET, o.coversCol, row, r.covers, o.key, !all) : '-';
          }
        }
        const word = v => v === 'kept' ? 'kept yours' : v === true ? 'filled' : v === false ? 'same' : v;
        rows.push({ day, sales: r.sales, covers: r.covers, 'board sales': word(a), 'board covers': word(b) });
      }
      await logout(page);
    } catch (e) { say(`${o.key}: backfill stopped: ${e.message}`); await shot(page, `${o.key}-backfill-error`); }
    finally { await ctx.close().catch(() => { }); }
    out(`\n================ ${o.key} · BACKFILL ================`); table(rows);
  }
}

// ---------------------------------------------------------------- main
async function pullOutlet(browser, o, bd, catchUp) {
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 900 }, timezoneId: 'Africa/Nairobi', locale: 'en-GB' });
  const page = await ctx.newPage(); page.setDefaultTimeout(30000);
  try {
    await login(page, o);
    // follow iPOS's own business date (Manuel, 27 Dec): until the team does the day close, iPOS stays on yesterday, so after 6am
    // the figures keep going to yesterday until the close, instead of moving to the new day by the clock
    try { await openReport(page, o); const b = await dateButtons(page); if (b) { const t = (await b[1].innerText()).trim(), iso = isoFromPage(t, pageDateFmt); if (iso) { POSDATE[o.key] = iso; log(`  iPOS business date (as the form opens): ${iso}`); } } } catch (e) { log('  iPOS business date not read: ' + e.message); }
    bd = followPos(bd, POSDATE[o.key]); if (bd.followed) say(`${o.key}: iPOS has not closed ${bd.day} yet, so the figures still go to ${bd.day}`);
    // the day the team just closed: one last pull of it, so sales rung after the last run and before the close are not lost
    let last = null;
    if (catchUp && !bd.followed && catchUp < bd.day) {
      const cb = { day: catchUp, first: catchUp.slice(0, 8) + '01', month: catchUp.slice(0, 7), closed: true, nairobi: bd.nairobi };
      try { say(`${o.key}: ${catchUp} is now closed in iPOS · final pull`); last = { bd: cb, mtd: await runReport(page, o, cb.first, cb.day, 'mtd-last'), today: await runReport(page, o, cb.day, cb.day, 'day-last') }; }
      catch (e) { say(`${o.key}: final pull of ${catchUp} skipped: ${e.message}`); }
    }
    say(`${o.key}: pull 1 · month to date ${bd.first} → ${bd.day}`);
    const mtd = await runReport(page, o, bd.first, bd.day, 'mtd');
    say(`${o.key}: pull 2 · business date ${bd.day}`);
    const today = await runReport(page, o, bd.day, bd.day, 'day');
    // sales and covers by the hour (month to date and today): splits sales into meals and shapes the waiters' shift targets
    let hours = null;
    try { say(`${o.key}: pull 3 · hourly sales ${bd.first} → ${bd.day}`); const hm = await hourly(page, o, bd.first, bd.day, 'hr-mtd'); const hd = await hourly(page, o, bd.day, bd.day, 'hr-day'); hours = { mtd: hm, day: hd }; }
    catch (e) { say(`${o.key}: hourly sales skipped: ${e.message}`); await shot(page, `${o.key}-hourly-error`); }
    let mine = null;
    try { mine = await upsellByWaiter(page, o, bd); } catch (e) { say(`${o.key}: upsell per waiter skipped: ${e.message}`); await shot(page, `${o.key}-upsell-error`); }
    await logout(page);
    return { mtd, today, mine, hours, bd, last };
  } catch (e) { await shot(page, `${o.key}-error`); await dumpHtml(page, `${o.key}-error`); throw e; }
  finally { await ctx.close().catch(() => { }); }
}
// ---- upsell per waiter: only when Mary (or the K2 Supervisor) has set an upsell with targets for today.
//      For each waiter with a target: today's Cashier Sales Detail for their iPOS user, counting the upsell items.
//      iPOS tags orders by the user who rang them (Waiter Wise Sales shows -N/A-), the same list the profiles use for sales.
async function upsellByWaiter(page, o, bd) {
  if (DRY || !db) return null;
  const up = (await db.doc(`upsell/${o.key}_${bd.day}`).get()).data();
  const items = up && Array.isArray(up.items) ? up.items.map(x => x && x.name).filter(Boolean) : [];
  const pids = up && up.targets ? Object.keys(up.targets).filter(k => Number(up.targets[k]) > 0) : [];
  if (!items.length || !pids.length) { log(`${o.key}: no upsell targets today, per-waiter pull not needed`); return null; }
  const cfg = JSON.parse(((await db.doc('squad/config').get()).data() || {}).json || '{}');
  const people = (cfg.people || []).filter(p => p && p.pid);
  const { matcher } = require('./squad');
  const low = v => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const keys = new Map();
  for (const p of people) for (const n of [...(p.ipos || []), p.name, p.display, String(p.name || '').split(/\s+/)[0]]) { const k = low(n); if (k && !keys.has(k)) keys.set(k, p.pid); }
  const who = matcher(people, keys);
  await openReport(page, o); await setDates(page, o, bd.day, bd.day); await setOutletBox(page, o);
  const names = await userNames(page);
  log(`${o.key}: ${names.length} names in the User list`);
  if (!names.length) throw new Error('the User list was empty');
  const want = new Set(pids), userOf = {};
  for (const n of names) { const pid = who(n, o.key); if (pid && want.has(pid) && !userOf[pid]) userOf[pid] = n; }
  const by = {}, alias = {}, missed = pids.filter(p => !userOf[p]), t0 = Date.now();
  if (missed.length) log(`${o.key}: no iPOS user found for ${missed.join(', ')}`);
  for (const pid of Object.keys(userOf)) {
    if (Date.now() - t0 > 9 * 60e3) { log(`${o.key}: upsell per waiter stopped at 9 minutes`); missed.push(pid); continue; }
    try {
      const r = await runReport(page, o, bd.day, bd.day, 'up-' + pid, userOf[pid]);
      const ppl = (r.waiters || []).filter(w => w && w.name);
      if (ppl.length > 1) throw new Error(`the report holds ${ppl.length} people, so the User filter did not take`);
      const m = {}; for (const it of items) m[it] = (r.items || []).filter(x => low(x.name) === low(it)).reduce((a, x) => a + (Number(x.qty) || 0), 0);
      by[pid] = m;
      if (ppl.length === 1) alias[pid] = String(ppl[0].name).trim(); // the short name iPOS uses for this person in its lists (e.g. "Jackie")
    } catch (e) { log(`${o.key}: upsell for ${pid} not read: ${e.message}`); missed.push(pid); }
  }
  say(`${o.key}: upsell per waiter read for ${Object.keys(by).length} of ${pids.length}`);
  await db.doc(`upsellby/${o.key}_${bd.day}`).set({ o: o.key, d: bd.day, items, by, missed, at: Date.now() });
  // remember those short names, so the profiles find this person's sales even when their iPOS name was not set by hand
  const learned = {}; for (const [pid, n] of Object.entries(alias)) if (n && !/^-*n\/?a-*$/i.test(n)) learned[low(n)] = pid;
  if (Object.keys(learned).length) await db.doc('meta/ipos_alias').set({ [o.key]: learned }, { merge: true });
  return by;
}
function show(o, bd, r, label) {
  out(`\n================ ${o.key} · ${label} ================`);
  out(`Total Sales: KES ${r.sales?.toLocaleString('en-US')}   Covers: ${r.covers}   Spend per cover: KES ${r.spc ? Math.round(r.spc).toLocaleString('en-US') : '—'}`);
  table(r.waiters.slice().sort((a, b) => b.sales - a.sales).map((w, i) => ({ rank: i + 1, waiter: w.name, sales: w.sales, covers: w.covers, 'spend/cover': w.spc ? Math.round(w.spc) : null })));
  if (r.frontOffice) out(`FrontOffice (not ranked): sales ${r.frontOffice.sales} · covers ${r.frontOffice.covers}`);
  if (r.notAssigned) out(`No waiter on the order (-N/A-, not ranked): sales ${r.notAssigned.sales} · covers ${r.notAssigned.covers}`);
  if (r.source) out(`Per-person list from: ${r.source}`);
}
(async () => {
  const bd = businessDay();
  say(`Nairobi time ${bd.nairobi} · business date ${bd.day}${bd.closed ? ' (final run for that day: closed)' : ''} · run type ${RUN_TYPE}${DRY ? ' · TEST ONLY: nothing is written to Firebase' : ''}`);
  if (!OUTLETS.length) throw new Error('No outlet selected');
  fire();
  const browser = await chromium.launch({ headless: true });
  if (/^backfill/i.test(RUN_TYPE)) { await backfill(browser, bd, /all/i.test(RUN_TYPE)); await browser.close(); return; }
  let failures = 0, squadBd = null, meta0 = {};
  if (!DRY) { try { const s = await db.doc('meta/ipos').get(); meta0 = s.exists ? s.data() : {}; } catch (e) { } }
  for (const o of OUTLETS) {
    if (!o.user || !o.pass || !o.code) { say(`${o.key}: skipped (its GitHub secrets are not set yet)`); continue; }
    let res = null, err = null; const t0 = Date.now();
    for (let attempt = 1; attempt <= 2 && !res; attempt++) {
      try { const m0 = meta0[o.key] || {}; res = await pullOutlet(browser, o, bd, m0.followed ? m0.lastDate : null); }
      catch (e) { err = e; say(`${o.key}: attempt ${attempt} failed: ${e.message}`); reportUrl = ''; if (attempt === 1) { say(`${o.key}: retrying once…`); await sleep(5000); } }
    }
    try {
      if (res) {
        const ob = res.bd || bd; if (ob.followed && (!squadBd || ob.day < squadBd.day)) squadBd = ob;
        if (res.last && !DRY) { show(o, res.last.bd, res.last.today, `FINAL ${res.last.bd.day}`); await save(o, res.last.bd, res.last.mtd, res.last.today, null); }
        show(o, ob, res.mtd, `MONTH TO DATE ${ob.first} → ${ob.day}`); show(o, ob, res.today, `BUSINESS DATE ${ob.day}`);
        if (!DRY) { await save(o, ob, res.mtd, res.today, res.hours); await record(o, ob, true, '', { sales: res.today.sales, covers: res.today.covers, mtdSales: res.mtd.sales, ms: Date.now() - t0 }); }
        say(`${o.key}: done`);
      } else { failures++; await record(o, bd, false, err && err.message, { ms: Date.now() - t0 }); say(`${o.key}: FAILED twice, last good figures kept`); }
    } catch (e) { failures++; say(`${o.key}: could not save to Firebase: ${e.message}`); }
    reportUrl = '';
  }
  await browser.close();
  // staff profiles: every waiter's own page, worked out from what is now in Firebase (both outlets, whichever pulled)
  if (!DRY) { try { await require('./squad').run(db, admin, squadBd || bd, log); } catch (e) { say('profiles: could not update: ' + e.message); } }
  if (failures) process.exitCode = 1;
})().catch(e => { console.error('Sync stopped:', e.message); process.exitCode = 1; })
  .finally(() => { try { fs.mkdirSync(DEBUG_DIR, { recursive: true }); fs.writeFileSync(path.join(DEBUG_DIR, 'log.txt'), LOGBUF.join('\n')); } catch (e) { } });
