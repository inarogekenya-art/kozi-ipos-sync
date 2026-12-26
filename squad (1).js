'use strict';
// Kozi · STAFF PROFILES, worked out after every iPOS pull (runs inside the GitHub job, with the Firebase service account).
// Reads:  squad/config (roster, rota, needs, prize, targets: published by Manuel's board), meta/ipos, ipos/* day + month docs,
//         reviews (this month), missing/*, noted/*, upsell/*, hype/*, the people's own day records (for points).
// Writes: wview/{pid} (each person's own page), wview/{pid}/days/{date} (throwback), odaily/{OUTLET}_{date} (who is on shift,
//         the race by names and ranks only, upsell pieces), opoints/{OUTLET}_{month} (points board), squadlog/* (squad scores).
// A waiter's page never holds anyone else's sales: other people appear by name and rank only.

const OUTS = ['JKIA', 'WILSON'];
const WORK = new Set(['AM', 'MOR', 'PM', 'NIGHT']);
const START = { AM: 6.5, MOR: 7, PM: 15, NIGHT: 19 };   // shift start, hours
const END = { AM: 15.5, MOR: 19, PM: 24, NIGHT: 31 };    // NIGHT runs to 07:00 the next day
const NBO = 3 * 3600e3;
const isoOf = d => d.toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return isoOf(d); };
const monday = iso => { const d = new Date(iso + 'T00:00:00Z'); return addDays(iso, -((d.getUTCDay() + 6) % 7)); };
const tsMs = a => a && typeof a.toMillis === 'function' ? a.toMillis() : typeof a === 'number' ? a : a && a._seconds ? a._seconds * 1000 : a && a.seconds ? a.seconds * 1000 : Date.parse(a) || 0;
const num = v => typeof v === 'number' && isFinite(v) ? v : null;
const low = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

// iPOS name -> person, the same way the board fills STAFF PERFORMANCE: exact name, then first name, then a spelling one
// letter off (added, dropped, changed or two swapped) when only one person fits, preferring people of that outlet.
function osa(a, b) {
  const m = a.length, n = b.length, d = Array.from({ length: m + 1 }, (_, i) => [i].concat(Array(n).fill(0)));
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[m][n];
}
function matcher(people, keys) {
  const lowN = v => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, ' ').trim(), tok1 = v => lowN(v).split(' ')[0] || '';
  const tags = new Map(people.map(p => [p.pid, [String(p.name || '').split(/\s+/)[0], p.display].concat(p.ipos || []).map(tok1).filter(k => k.length >= 4)]));
  const memo = new Map();
  return (name, o) => {
    const n = lowN(name); if (!n) return null;
    const mk = n + '|' + (o || ''); if (memo.has(mk)) return memo.get(mk);
    let r = keys.get(n) || null;
    const f = tok1(n);
    if (!r) r = keys.get(f) || null;
    if (!r && f.length >= 5) {
      let c = people.filter(p => tags.get(p.pid).some(k => osa(k, f) <= 1));
      if (c.length > 1 && o) c = c.filter(p => p.outlet === o || p.both);
      if (c.length === 1) r = c[0].pid;
    }
    memo.set(mk, r); return r;
  };
}

async function run(db, admin, bd, log = console.log) {
  const cfgSnap = await db.doc('squad/config').get();
  if (!cfgSnap.exists) { log('profiles: squad/config not published yet (Manuel opens the board once to publish it) — skipped'); return; }
  const cfg = JSON.parse(cfgSnap.data().json || '{}');
  const people = (cfg.people || []).filter(p => p && p.pid);
  if (!people.length) { log('profiles: no staff in squad/config — skipped'); return; }
  const rota = cfg.rota || {}, needs = cfg.needs || {}, targetsOn = !!(cfg.targets && cfg.targets.perCover);
  const day = bd.day, month = day.slice(0, 7), yday = addDays(day, -1), wk0 = monday(day), lw0 = addDays(wk0, -7), lwEnd = addDays(day, -7);
  const meta = (await db.doc('meta/ipos').get()).data() || {};
  const okAt = o => tsMs(meta[o] && meta[o].lastOk), failAt = o => tsMs(meta[o] && meta[o].lastFail);

  // ---- iPOS docs
  const cache = new Map();
  const ipos = async id => { if (!cache.has(id)) { const s = await db.doc('ipos/' + id).get(); cache.set(id, s.exists ? s.data() : null); } return cache.get(id); };
  const dayDocs = {}; // o -> iso -> doc
  for (const o of OUTS) {
    dayDocs[o] = {};
    for (let d = lw0; d <= day; d = addDays(d, 1)) dayDocs[o][d] = await ipos(o + '_' + d);
  }
  const mtd = {}; for (const o of OUTS) mtd[o] = await ipos(o + '_MTD_' + month);

  // ---- who is who in iPOS: the person's iPOS login names (set in the Staff panel), else their tile name / first name
  const keys = new Map(); // lower name -> pid
  for (const p of people) {
    for (const n of [...(p.ipos || []), p.display, String(p.name || '').split(/\s+/)[0]]) { const k = low(n); if (k && !keys.has(k)) keys.set(k, p.pid); }
  }
  // short names iPOS uses in its lists, learned by the sync from each person's own report (meta/ipos_alias); never over a name set by hand
  try { const al = (await db.doc('meta/ipos_alias').get()).data() || {}; const ids = new Set(people.map(p => p.pid)); for (const o of OUTS) for (const [k, pid] of Object.entries(al[o] || {})) if (ids.has(pid) && !keys.has(low(k))) keys.set(low(k), pid); } catch (e) { }
  const pidOf = matcher(people, keys);
  const lines = doc => doc && Array.isArray(doc.waiters) ? doc.waiters : [];
  const fig = (doc, pid) => { let s = 0, c = 0, any = false; for (const w of lines(doc)) if (pidOf(w.name, doc.outlet) === pid) { s += w.sales || 0; c += w.covers || 0; any = true; } return any ? { sales: s, covers: c, spc: c ? s / c : null } : null; };
  const sumDays = (o, pid, from, to) => { let s = 0, c = 0; for (let d = from; d <= to; d = addDays(d, 1)) { const f = fig(dayDocs[o][d], pid); if (f) { s += f.sales; c += f.covers; } } return { sales: s, covers: c }; };
  const unmatched = new Set(); for (const o of OUTS) for (const w of lines(dayDocs[o][day]).concat(lines(mtd[o]))) if (!pidOf(w.name, o)) unmatched.add(o + ':' + w.name);
  if (unmatched.size) log('profiles: iPOS names with no profile (set "iPOS name" in the Staff panel): ' + [...unmatched].join(', '));

  // ---- where each person is today: the outlet they have sales at, else their home outlet
  const P = new Map(people.map(p => [p.pid, p]));
  const where = {};
  for (const p of people) {
    let o = OUTS.includes(p.outlet) ? p.outlet : 'JKIA';
    if (p.both) { const a = fig(dayDocs.JKIA[day], p.pid), b = fig(dayDocs.WILSON[day], p.pid); if ((a && a.sales) || (b && b.sales)) o = (b && b.sales || 0) > (a && a.sales || 0) ? 'WILSON' : 'JKIA'; }
    where[p.pid] = o;
  }
  const code = (pid, d) => String(((rota[pid] || {})[d]) || '').toUpperCase();
  const isWaiter = p => p.team === 'waiter';

  // ---- reviews this month (points + squad score)
  const m0 = month + '-01', m0ms = Date.parse(m0 + 'T00:00:00Z') - NBO;
  const revSnap = await db.collection('reviews').where('at', '>=', admin.firestore.Timestamp.fromMillis(m0ms)).get();
  const reviews = revSnap.docs.map(d => d.data()).filter(r => !r.v).map(r => { const ms = tsMs(r.at), t = new Date(ms + NBO); return { ...r, ms, d: isoOf(t), h: t.getUTCHours() + t.getUTCMinutes() / 60 }; });
  const byFull = new Map(people.map(p => [low(p.name), p.pid]));

  // ---- other inputs for today
  const get = async path => { const s = await db.doc(path).get(); return s.exists ? s.data() : null; };
  const missing = {}, upsell = {};
  const upBy = {}; // pieces of the upsell item each waiter sold today (sync.js reads iPOS per user when there are targets)
  for (const o of OUTS) { missing[o] = await get('missing/' + o + '_' + day); upsell[o] = await get('upsell/' + o + '_' + day); upBy[o] = await get('upsellby/' + o + '_' + day); }
  const notedSnap = await db.collection('noted').where('d', '==', day).get();
  const noted = {}; notedSnap.docs.forEach(d => { const x = d.data(); noted[x.p] = x.items || {}; });
  const hypeSnap = await db.collection('hype').where('d', '>=', m0).get();
  const hypes = hypeSnap.docs.map(d => d.data());

  // ---- per outlet: who is on shift today, the race, upsell pieces, squads
  const target = o => targetsOn && num((needs[o] || {}).rest) != null ? Math.max(0, needs[o].rest) : null;
  const odaily = {}, squads = {};
  for (const o of OUTS) {
    const on = people.filter(p => !p.casual && WORK.has(code(p.pid, day)) && where[p.pid] === o);
    const tdoc = dayDocs[o][day];
    const race = on.filter(isWaiter).map(p => ({ p, f: fig(tdoc, p.pid) })).filter(x => x.f && x.f.covers).sort((a, b) => b.f.spc - a.f.spc).map(x => x.p.display);
    const up = upsell[o];
    const sold = {}; let soldAny = false;
    if (up && Array.isArray(up.items)) for (const it of up.items) { const hit = ((tdoc && tdoc.items) || []).filter(x => low(x.name) === low(it.name)); if (tdoc) { sold[it.name] = hit.reduce((a, x) => a + (x.qty || 0), 0); soldAny = true; } }
    const mi = ((missing[o] && missing[o].items) || []).map(x => x.name);
    odaily[o] = { o, d: day, asAt: okAt(o) || null, asAtOk: !(failAt(o) > okAt(o)), onShift: on.map(p => ({ pid: p.pid, name: p.display, w: isWaiter(p), code: code(p.pid, day) })), race, raceBy: 'spc', sold: soldAny ? sold : null, soldTeam: true, missingItems: mi };
    // squads: everyone at this outlet on the same shift (waiters and kitchen)
    const groups = new Map(); for (const p of on) { const c = code(p.pid, day); if (!groups.has(c)) groups.set(c, []); groups.get(c).push(p); }
    for (const [c, g] of groups) {
      const ws = g.filter(isWaiter);
      let s = 0, cv = 0; for (const p of ws) { const f = fig(tdoc, p.pid); if (f) { s += f.sales; cv += f.covers; } }
      const a = START[c], b = END[c];
      const rv = reviews.filter(r => String(r.o).toUpperCase() === o && ((r.d === day && r.h >= a && r.h < Math.min(b, 24)) || (b > 24 && r.d === addDays(day, 1) && r.h < b - 24)));
      const rvPart = rv.length ? rv.reduce((x, r) => x + ((r.f || 0) + (r.s || 0)) / 2, 0) / rv.length : null;
      const startMs = Date.parse(day + 'T00:00:00Z') - NBO + a * 3600e3;
      const checked = !mi.length ? 1 : ws.length ? ws.filter(p => mi.every(n => num((noted[p.pid] || {})[n]) != null && noted[p.pid][n] <= startMs)).length / ws.length : null;
      const tg = target(o);
      const parts = [
        { k: 'Shift sales vs team target (40)', v: null },
        { k: 'Guest reviews (25)', v: rvPart == null ? null : Math.round((rvPart - 1) / 3 * 25) },
        { k: 'Spend per cover vs target (20)', v: tg && cv ? Math.round(Math.min(1, (s / cv) / tg) * 20) : tg === 0 && cv ? 20 : null },
        { k: 'Missing items checked (15)', v: checked == null ? null : Math.round(checked * 15) },
      ];
      const sofar = parts.reduce((x, p) => x + (p.v || 0), 0), total = parts.every(p => p.v != null) ? sofar : null;
      squads[o + '_' + c] = { people: g.map(p => p.display), parts, sofar, total };
      await db.doc(`squadlog/${o}_${day}_${c}`).set({ o, d: day, code: c, people: g.map(p => p.display), pids: g.map(p => p.pid), parts, sofar, total, at: Date.now() });
    }
    await db.doc(`odaily/${o}_${day}`).set(odaily[o]);
  }

  // ---- points this month: +20 good review naming you, +30 per-cover target hit (when targets are on), +15 hype (both, if the hyped hit it)
  const dayRec = {}; // pid -> iso -> saved day record (for target hits)
  for (const p of people) {
    dayRec[p.pid] = {};
    const q = await db.collection('wview').doc(p.pid).collection('days').where('d', '>=', m0).get();
    q.docs.forEach(d => { dayRec[p.pid][d.id] = d.data(); });
  }
  const hitOn = (pid, d) => !!(dayRec[pid][d] && dayRec[pid][d].hitPc);
  const pts = {}; const P0 = pid => (pts[pid] = pts[pid] || { month: 0, rev: 0, hit: 0, hype: 0, cover: 0 });
  // +20 for each finished day covering a supervisor's day off (approved hand-overs, kozi-team.js)
  try {
    const cq = await db.collection('covers').where('status', '==', 'ok').get();
    cq.docs.forEach(d => { const c = d.data(); (c.days || []).forEach(x => { if (x >= m0 && x < day && x.slice(0, 7) === month && P.has(c.to)) { const y = P0(c.to); y.cover++; y.month += 20; } }); });
  } catch (e) { console.warn('covers', e.message); }
  for (const r of reviews) { const pid = r.w ? byFull.get(low(r.w)) || pidOf(r.w) : null; if (pid && P.has(pid) && (r.s || 0) >= 3) { const x = P0(pid); x.rev++; x.month += 20; } }
  // today's hit is worked out below; earlier days come from the saved records
  const todayHit = {};
  for (const p of people) {
    const tg = target(where[p.pid]); const f = fig(dayDocs[where[p.pid]][day], p.pid);
    todayHit[p.pid] = !!(tg != null && f && f.covers && f.spc >= tg);
  }
  if (targetsOn) for (const p of people) for (const d in dayRec[p.pid]) if (d !== day && hitOn(p.pid, d)) { const x = P0(p.pid); x.hit++; x.month += 30; }
  if (targetsOn) for (const p of people) if (todayHit[p.pid]) { const x = P0(p.pid); x.hit++; x.month += 30; }
  if (targetsOn) for (const h of hypes) { const ok = h.d === day ? todayHit[h.to] : hitOn(h.to, h.d); if (ok && P.has(h.from) && P.has(h.to)) { P0(h.from).hype++; P0(h.from).month += 15; P0(h.to).hype++; P0(h.to).month += 15; } }
  // ---- cooks and stewards: points for doing the job (kozi-cook.js / kitchen QR / washroom QR), at most 30 a day each, like a waiter's target hit
  // cooks: +10 production sheet, +10 mise en place check (sending it, or being named responsible), +10 expiry check
  // stewards: 20 a shift for every washroom check of the shift on time (day 7am-7pm hourly, night 7pm-7am every 2 hours), less if late or missed
  const job = {}; const J = (pid, d, k, v) => { if (!pid || !P.has(pid) || !d || d < m0 || d > day || d.slice(0, 7) !== month) return; const x = (job[pid] = job[pid] || {}); const y = (x[d] = x[d] || {}); y[k] = Math.max(y[k] || 0, 0) + v; };
  const hourOf = ms => new Date(ms + NBO).getUTCHours() + new Date(ms + NBO).getUTCMinutes() / 60, bdOf = ms => { const t = new Date(ms + NBO); if (t.getUTCHours() < 6) t.setUTCDate(t.getUTCDate() - 1); return isoOf(t); };
  const leadDay = {};
  try {
    const kq = await db.collection('kcheck').where('d', '>=', m0).get();
    kq.docs.forEach(s => { const c = s.data(); if (!c || c.status === 'rejected') return; const k = c.kind === 'expiry' ? 'exp' : 'mise';
      if (c.kind === 'mise' && c.status === 'verified' && c.at && hourOf(c.at) < 11 && c.vat && bdOf(c.vat) === c.d) (leadDay[c.o + '|' + c.d] = leadDay[c.o + '|' + c.d] || {}).mise = true;
      if (c.by) J(c.by, c.d, k, 10);
      if (c.kind === 'mise') [...new Set((c.items || []).map(i => i && i.who).filter(Boolean))].forEach(w => { if (w !== c.by) J(w, c.d, 'mise', 10); }); });
  } catch (e) { console.warn('kcheck points', e.message); }
  const prodDocs = [], miseLogs = [], kcDocs = [];
  try {
    const pq = await db.collection('production').where('date', '>=', m0).get();
    pq.docs.forEach(s => { const c = s.data(); if (!c) return; prodDocs.push(c); if (c.byPid) J(c.byPid, c.date, 'prod', 10); }); // +10 every sheet, any time
  } catch (e) { console.warn('production points', e.message); }
  try { // cooks' own mise en place logs (kozi-kitchen.js): +10 every log, any time
    const mq = await db.collection('kmise').where('d', '>=', m0).get();
    mq.docs.forEach(s => { const c = s.data(); if (!c) return; miseLogs.push(c); if (c.byPid && c.status !== 'declined') J(c.byPid, c.d, 'mise', 10); });
  } catch (e) { console.warn('kmise points', e.message); }
  try { // stewards' kitchen assist: +5 each once the kitchen confirms (first 3 a day) or Manuel approves (extras)
    const aq = await db.collection('kassist').where('d', '>=', m0).get();
    aq.docs.forEach(s => { const c = s.data(); if (c && c.pid && (c.status === 'ok' || c.status === 'xok')) J(c.pid, c.d, 'assist', 5); });
  } catch (e) { console.warn('kassist points', e.message); }
  // leaders (head chef, kitchen checker, the outlet's supervisor): +10 a day when the kitchen's mise en place and production were both
  // done before service (11am) and verified the same day
  const LEADS = {}; for (const p of people) if (p.team === 'kitchen' && p.lead) (LEADS[p.outlet] = LEADS[p.outlet] || []).push(p.pid);
  const SUPV = { JKIA: 'mary', WILSON: 'wsup' }, supPts = { mary: {}, wsup: {} };
  for (const c of prodDocs) if (c.o && c.at && hourOf(c.at) < 11 && c.vat && bdOf(c.vat) === c.date) (leadDay[c.o + '|' + c.date] = leadDay[c.o + '|' + c.date] || {}).prod = true;
  for (const c of miseLogs) if (c.o && c.at && hourOf(c.at) < 11 && c.vat && bdOf(c.vat) === c.d) (leadDay[c.o + '|' + c.d] = leadDay[c.o + '|' + c.d] || {}).mise = true;
  for (const k in leadDay) { const [o, d] = k.split('|'); if (!leadDay[k].prod || !leadDay[k].mise) continue; (LEADS[o] || []).forEach(pid => J(pid, d, 'lead', 10)); if (SUPV[o] && d >= m0 && d <= day && d.slice(0, 7) === month) supPts[SUPV[o]][d] = 10; }
  // good food from a guest (food 3 or 4 of 4) while the kitchen is on shift: +10 to every cook on that shift
  const fires = {}; // o|d -> count, for the 🔥🔥🔥 "kitchen's on fire" line
  for (const r of reviews) {
    if (!(Number(r.f) >= 3) || !r.o) continue; const o = String(r.o).toUpperCase();
    let hit = '';
    for (const p of people) {
      if (p.team !== 'kitchen' || p.outlet !== o) continue;
      for (const dd of [r.d, addDays(r.d, -1)]) { const c = code(p.pid, dd), a = START[c], b = END[c]; if (a == null) continue; const h = dd === r.d ? r.h : r.h + 24; if (h >= a && h < b) { J(p.pid, dd, 'food', 10); hit = dd; break; } }
    }
    if (hit) fires[o + '|' + hit] = (fires[o + '|' + hit] || 0) + 1;
  }
  try {
    const wq = await db.collection('wash').where('d', '>=', m0).get();
    const DUE = { day: 12 * 2, night: 6 * 2 }, sh = {}; // slots x 2 washrooms
    wq.docs.forEach(s => { const c = s.data(); if (!c || !c.by) return; const late = Number(c.late) || 0, v = late <= 15 ? 1 : late <= 30 ? 0.5 : 0; const k = c.by + '|' + c.d + '|' + (Number(c.h) >= 19 ? 'night' : 'day'); sh[k] = (sh[k] || 0) + v; });
    for (const k in sh) { const [pid, d, s] = k.split('|'); const v = Math.min(20, Math.round(20 * sh[k] / DUE[s])); if (v) J(pid, d, 'wash', v); }
  } catch (e) { console.warn('wash points', e.message); }
  for (const pid in job) for (const d in job[pid]) {
    // kitchen jobs: +10 each sheet / mise log / expiry check, up to 50 a day; leaders +10; good food +10 a review (up to 50); assist +5 each (up to 30)
    const y = job[pid][d], kit = Math.min(50, (y.prod || 0) + (y.mise || 0) + (y.exp || 0)), wash = Math.min(40, Math.round(y.wash || 0));
    const lead = Math.min(10, y.lead || 0), food = Math.min(50, y.food || 0), assist = Math.min(30, y.assist || 0);
    const add = kit + wash + lead + food + assist; if (!add) continue; const x = P0(pid); x.month += add;
    if (kit) x.kjob = (x.kjob || 0) + Math.round(kit / 10); if (wash) x.wash = (x.wash || 0) + wash;
    if (lead) x.klead = (x.klead || 0) + 1; if (food) x.kfood = (x.kfood || 0) + food / 10; if (assist) x.kassist = (x.kassist || 0) + assist / 5;
  }
  const prize = (cfg.prize || {})[month] || '';
  const pboard = {};
  for (const o of OUTS) {
    const here = people.filter(p => (p.outlet === o || p.both) && !p.hidden && (p.team === 'waiter' || p.team === 'kitchen' || p.team === 'steward'));
    pboard[o] = here.map(p => { const x = pts[p.pid] || {}; return { pid: p.pid, name: p.display, team: p.team, pts: x.month || 0, // split for the morning email's rankings (points, not counts)
      split: { rev: (x.rev || 0) * 20, hit: (x.hit || 0) * 30, hype: (x.hype || 0) * 15, cover: (x.cover || 0) * 20, kjob: (x.kjob || 0) * 10, klead: (x.klead || 0) * 10, kfood: (x.kfood || 0) * 10, kassist: (x.kassist || 0) * 5, wash: x.wash || 0 } }; }).sort((a, b) => b.pts - a.pts || a.name.localeCompare(b.name));
    await db.doc(`opoints/${o}_${month}`).set({ o, month, board: pboard[o], prize, at: Date.now() });
  }

  // ---- best squad this month (for "Top squad this month")
  const logs = (await db.collection('squadlog').where('d', '>=', m0).get()).docs.map(d => d.data());
  const topTeam = {};
  for (const o of OUTS) { const g = new Map(); for (const L of logs) { if (L.o !== o || L.total == null || (L.people || []).length < 2) continue; const k = L.people.slice().sort().join(' · '); const x = g.get(k) || { n: 0, s: 0 }; x.n++; x.s += L.total; g.set(k, x); } const best = [...g.entries()].sort((a, b) => b[1].s / b[1].n - a[1].s / a[1].n)[0]; topTeam[o] = best ? best[0] : ''; }

  // ---- each person's page
  let n = 0;
  for (const p of people) {
    const o = where[p.pid], home = OUTS.includes(p.outlet) ? p.outlet : 'JKIA';
    const outs = p.both ? OUTS : [home];
    const byOutlet = {};
    for (const x of outs) {
      const t = fig(dayDocs[x][day], p.pid) || {}, y = fig(dayDocs[x][yday], p.pid) || {}, m = fig(mtd[x], p.pid) || {};
      const wk = sumDays(x, p.pid, wk0, day), lw = sumDays(x, p.pid, lw0, lwEnd);
      byOutlet[x] = { todaySales: t.sales || 0, todayCovers: t.covers || 0, ySales: y.sales || 0, yCovers: y.covers || 0, mtdSales: m.sales || 0, mtdCovers: m.covers || 0, weekSales: wk.sales, lastWeekSales: lw.sales };
    }
    // week leaderboard at each outlet (waiters, names and rank only)
    for (const x of outs) {
      const ws = people.filter(q => isWaiter(q) && !q.hidden && (q.outlet === x || q.both));
      const ranked = ws.map(q => ({ q, s: sumDays(x, q.pid, wk0, day).sales })).filter(r => r.s > 0).sort((a, b) => b.s - a.s);
      const i = ranked.findIndex(r => r.q.pid === p.pid); if (byOutlet[x]) byOutlet[x].weekRank = i >= 0 ? i + 1 : null;
      if (x === o) byOutlet._board = ranked.map(r => ({ name: r.q.display, me: r.q.pid === p.pid }));
    }
    const board = byOutlet._board || []; delete byOutlet._board;
    const sum = k => Object.values(byOutlet).reduce((a, b) => a + (b[k] || 0), 0);
    const T = { outlet: o, code: code(p.pid, day), sales: sum('todaySales') || (fig(dayDocs[o][day], p.pid) ? 0 : null), covers: sum('todayCovers') || null, target: null };
    { const sh = ((needs[o] || {}).shift || {})[p.pid]; if (sh && day === (cfg.today || day)) { T.target = num(sh.sales); T.coversTarget = num(sh.covers); T.shiftWhy = sh.why ? { why: sh.why, meal: sh.meal || {}, mealTot: sh.mealTot || {}, tot: sh.tot, asPer: sh.asPer } : null; } } // shift targets from the 2027 budget (board publishes them with the rota)
    if (T.sales === 0 && !T.covers) T.sales = null;
    T.spc = T.covers ? sum('todaySales') / T.covers : null;
    T.off = !WORK.has(T.code) && !!T.code;
    const yS = sum('ySales'), yC = sum('yCovers');
    const yCode = code(p.pid, yday);
    const Y = { sales: yS || null, covers: yC || null, spc: yC ? yS / yC : null, target: null, deficit: null, off: !WORK.has(yCode) && !!yCode };
    const mS = sum('mtdSales'), mC = sum('mtdCovers');
    const split = {}; if (outs.length > 1) for (const x of outs) split[x] = { sales: byOutlet[x].mtdSales, covers: byOutlet[x].mtdCovers };
    const M = { sales: mS, covers: mC, spc: mC ? mS / mC : null, target: null, split };
    const tg = target(o), rest = num((needs[o] || {}).rest);
    const pp = pts[p.pid] || { month: 0, rev: 0, hit: 0, hype: 0, cover: 0 };
    const rank = (pboard[o] || []).findIndex(x => x.pid === p.pid) + 1;
    const how = []; if (pp.rev) how.push({ n: pp.rev, what: 'good review' }); if (pp.hit) how.push({ n: pp.hit, what: 'target hit' }); if (pp.hype) how.push({ n: pp.hype, what: 'hype' }); if (pp.cover) how.push({ n: pp.cover, what: 'cover day' }); if (pp.kjob) how.push({ n: pp.kjob, what: 'kitchen job' }); if (pp.wash) how.push({ n: pp.wash, what: 'washroom point' }); if (pp.kfood) how.push({ n: pp.kfood, what: 'good food' }); if (pp.klead) how.push({ n: pp.klead, what: 'kitchen ready on time' }); if (pp.kassist) how.push({ n: pp.kassist, what: 'kitchen assist' });
    const squad = WORK.has(T.code) ? squads[o + '_' + T.code] || null : null;
    const up = upsell[o];
    const rotaOut = {}; for (let i = -1; i <= 21; i++) { const d = addDays(day, i), c = code(p.pid, d); if (c) rotaOut[d] = c; }
    const asAt = okAt(o) || null;
    const ub = upBy[o], upMine = ub && ub.by && ub.by[p.pid] && up && Array.isArray(up.items) ? { d: day, sold: ub.by[p.pid], at: ub.at || null } : null;
    const view = {
      pid: p.pid, name: p.display, outlet: home, both: !!p.both, day, asAt, asAtOk: !(failAt(o) > okAt(o)), status: bd.closed ? 'closed' : 'live',
      today: T, yesterday: Y, mtd: M, byOutlet, monthNeeds: num((needs[o] || {}).month), pcTarget: tg, pcReached: targetsOn && rest != null && rest <= 0, targetsOn,
      board, topTeam: topTeam[o] || '', points: { month: pp.month, rank: rank || null, how }, prize, squad, rota: rotaOut, upsellMine: upMine, fire: p.team === 'kitchen' ? (fires[home + '|' + day] || 0) : 0, at: Date.now(),
    };
    await db.doc('wview/' + p.pid).set(view);
    const mi = (missing[o] && missing[o].items) || [];
    const upItem = up && up.items && up.items[0];
    await db.doc(`wview/${p.pid}/days/${day}`).set({
      d: day, asAt, today: T, squad, board, points: { month: pp.month, rank: rank || null, how }, pcTarget: tg, hitPc: todayHit[p.pid],
      missing: mi, noted: noted[p.pid] || {}, upsell: up ? { items: up.items || [], targets: up.targets || {} } : null,
      upsellSold: upItem && upMine && typeof upMine.sold[upItem.name] === 'number' ? upMine.sold[upItem.name] : upItem && odaily[o].sold ? (odaily[o].sold[upItem.name] ?? null) : null,
      upsellTeam: !(upItem && upMine && typeof upMine.sold[upItem.name] === 'number'), at: Date.now(),
    });
    n++;
  }
  // supervisors: their "kitchen ready on time" days (Mary at JKIA, the K2 supervisor at Wilson)
  for (const s in supPts) { const days = Object.keys(supPts[s]).sort(); try { await db.doc('leadpts/' + s).set({ month, days, pts: days.length * 10, fire: fires[(s === 'mary' ? 'JKIA' : 'WILSON') + '|' + day] || 0, at: Date.now() }); } catch (e) { console.warn('leadpts', e.message); } }
  log(`profiles: ${n} profile(s) updated for ${day}`);
}

module.exports = { run, matcher };
