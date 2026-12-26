/* Kozi · washroom watch. Runs every hour at :35 (GitHub Actions, .github/workflows/washwatch.yml).
   For each outlet it looks at today's washroom checks (wash/*) and sends to the supervisor's bell (holla/*):
   - a washroom hour not checked by half past: one message, naming the steward(s) on shift;
   - the same washroom missed two hours in a row: a red message (Manuel's board shows it in his bell too);
   - something reported broken in a check: one message with what is broken (the photo is in Washroom checks);
   - at the 07:35 run: the supervisor's MORNING BRIEF (yesterday's sales and covers, washrooms, what is still missing or
     broken, open food cases and danger points, who is on today, and one line: today's focus), as a pop-up on her phone.
   Each message has a fixed id, so a message is never sent twice. Reads squad/config (people, rota) published by the board. */
'use strict';
let admin = null; // loaded only when run by GitHub

const NB = 3 * 3600e3, MIN = 60e3;
const SLOTS = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 23, 25, 27, 29];
const SIDES = { men: "Men's", ladies: "Ladies'" };
const OUTS = ['JKIA', 'WILSON'], ONAME = { JKIA: 'Kozi JKIA', WILSON: 'Kozi Wilson' }, SUP = { JKIA: 'mary', WILSON: 'wsup' };
const START = { AM: 6.5, MOR: 7, PM: 15, NIGHT: 19 }, END = { AM: 15.5, MOR: 19, PM: 24, NIGHT: 31 };
const isoOf = d => d.toISOString().slice(0, 10);
const bdIso = (ms = Date.now()) => { const d = new Date(ms + NB); if (d.getUTCHours() < 6) d.setUTCDate(d.getUTCDate() - 1); return isoOf(d); };
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return isoOf(d); };
const slotMs = (d, h) => Date.parse(d + 'T00:00:00Z') - NB + h * 3600e3;
const hLabel = h0 => { const h = h0 % 24; return h === 0 ? 'midnight' : h === 12 ? '12 noon' : (h % 12 || 12) + (h < 12 ? 'am' : 'pm'); };
const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const nice = d => { const x = new Date(d + 'T00:00:00Z'); return `${WD[x.getUTCDay()]} ${x.getUTCDate()} ${MON[x.getUTCMonth()]}`; };

// the hour grid for one washroom on one business day: which slots are due and which are missed by `now`
function grid(checks, d, side, now) {
  return SLOTS.map(h => { const s = slotMs(d, h), c = checks.find(x => x.d === d && x.side === side && x.h === h);
    const st = c ? 'done' : now > s + 30 * MIN ? 'missed' : 'later'; return { h, st, s }; });
}
function onShift(people, rota, o, d, h) {
  return people.filter(p => p.team === 'steward' && String(p.outlet).toUpperCase() === o && !p.hidden).filter(p => {
    for (const [dd, hh] of [[d, h], [addDays(d, -1), h + 24]]) { const c = String(((rota[p.pid] || {})[dd]) || '').toUpperCase(); if (START[c] != null && hh >= START[c] && hh < END[c]) return true; }
    return false; }).map(p => p.display || String(p.name || '').split(/\s+/)[0]);
}

const kes = n => 'KES ' + Math.round(n).toLocaleString('en-US');
const num = v => { const x = typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).replace(/,/g, '')); return isFinite(x) ? x : null; };
const CODES_ON = c => START[String(c || '').toUpperCase()] != null;
async function brief(db, o, d, yd, people, rota, wash, send, now) {
  const sup = SUP[o], get = async p => { const s = await db.doc(p).get(); return s.exists ? s.data() : null; };
  const cfgS = await get('squad/config'), cfg = cfgS ? JSON.parse(cfgS.json || '{}') : {}, need = num(((cfg.needs || {})[o] || {}).rest);
  const L = [], focus = [];
  // 1 · yesterday's sales and covers (iPOS), spend per cover against what the month needs
  const ip = await get(`ipos/${o}_${yd}`), sales = ip ? num(ip.sales) : null, cov = ip ? num(ip.covers) : null;
  if (sales != null) { const spc = cov ? sales / cov : null;
    L.push(`💰 Yesterday: ${kes(sales)} · ${cov || 0} covers${spc ? ` · ${kes(spc)} a cover` : ''}${need && spc ? (spc >= need ? ` ✓ (need ${kes(need)})` : ` ✗ need ${kes(need)}`) : ''}`);
    if (need && spc && spc < need) focus.push([3, `Spend per cover: ${kes(need - spc)} short. Push the upsell and starters today.`]);
  } else L.push('💰 Yesterday: no iPOS figures yet.');
  // 2 · washroom
  if (wash && wash.due) { L.push(`🚻 Washrooms: ${wash.done} of ${wash.due} checks done${wash.missH.length ? ` · missed ${wash.missH.slice(0, 6).join(', ')}${wash.missH.length > 6 ? '…' : ''}` : ' · none missed 👏'}`); if (wash.missH.length >= 3) focus.push([2, `Washrooms: ${wash.missH.length} checks missed yesterday. Talk to the stewards before the 8am check.`]); }
  // 3 · still missing or broken
  const outs = (await db.collection('kout').where('o', '==', o).get()).docs.map(x => x.data()).filter(x => x.status === 'open');
  const fixes = (await db.collection('wash').where('o', '==', o).where('m', '==', d.slice(0, 7)).get()).docs.map(x => x.data()).filter(x => x.issue === 'open' && (x.issues || []).length);
  const miss = await get(`missing/${o}_${d}`) || await get(`missing/${o}_${yd}`);
  const outNames = [...new Set(outs.map(x => x.name).concat(((miss && miss.items) || []).map(i => i.name)))];
  L.push(outNames.length || fixes.length ? `🚫 Not sorted: ${outNames.length ? outNames.slice(0, 5).join(', ') + (outNames.length > 5 ? '…' : '') : ''}${outNames.length && fixes.length ? ' · ' : ''}${fixes.length ? fixes.length + ' washroom repair' + (fixes.length > 1 ? 's' : '') + ' open' : ''}` : '🚫 Nothing missing or broken. 👍');
  if (outNames.length) focus.push([4, `Get ${outNames[0]} back on the menu, or brief the waiters on what to offer instead.`]);
  // 4 · bad food cases and danger points waiting on her
  const cases = (await db.collection('kcase').where('o', '==', o).get()).docs.map(x => x.data()).filter(x => x.status !== 'closed');
  const flags = (await db.collection('flags').where('o', '==', o).where('d', '==', yd).get()).docs.map(x => x.data());
  L.push(cases.length || flags.length ? `🍽️ ${cases.length ? cases.length + ' food case' + (cases.length > 1 ? 's' : '') + ' open' + (cases[0].dish ? ' (' + cases[0].dish + ')' : '') : 'No open food case'}${flags.length ? ` · ${flags.length} danger point${flags.length > 1 ? 's' : ''} yesterday` : ''}` : '🍽️ No open food case, no danger points. 🔥');
  if (cases.length) focus.push([1, `Close the open food case${cases[0].dish ? ' on ' + cases[0].dish : ''} with the kitchen today.`]);
  // 5 · on shift today
  const on = people.filter(p => String(p.outlet).toUpperCase() === o && !p.hidden && CODES_ON(((rota[p.pid] || {})[d]))).map(p => ({ n: p.display || String(p.name || '').split(/\s+/)[0], t: p.team, c: String(rota[p.pid][d]).toUpperCase() }));
  const grp = t => on.filter(x => x.t === t).map(x => `${x.n} ${x.c}`).join(', ');
  L.push(on.length ? `👥 Today: ${[['waiter', 'Floor'], ['kitchen', 'Kitchen'], ['steward', 'Stewards']].map(([t, l]) => grp(t) ? `${l}: ${grp(t)}` : '').filter(Boolean).join(' · ')}` : '👥 Today: the rota is empty for today. Fill it in.');
  if (!on.length) focus.push([2, 'Fill in today\'s rota so everyone knows their shift.']);
  focus.sort((a, b) => a[0] - b[0]);
  const top = focus.length ? focus[0][1] : (need ? `Keep it going: every table at ${kes(need)} a cover or more.` : 'Keep it going: a great service and every review asked for.');
  const text = L.join('\n') + '\n\n🎯 Today\'s focus: ' + top;
  await send(`brief_${o}_${d}`, [sup], '☀️ Morning brief', text, { pop: true, emoji: '☀️', title: `Good morning! Your ${ONAME[o]} brief`, when: nice(d), ok: "Let's go! 💪" });
}

async function run(db, now = Date.now(), log = console.log) {
  let people = [], rota = {};
  try { const s = await db.doc('squad/config').get(); const cfg = s.exists ? JSON.parse(s.data().json || '{}') : {}; people = (cfg.people || []).filter(p => p && p.pid); rota = cfg.rota || {}; } catch (e) { log('no squad/config:', e.message); }
  const d = bdIso(now), yd = addDays(d, -1), hourNbo = new Date(now + NB).getUTCHours(), sent = [], briefs = {};
  const send = async (id, to, tag, text, extra = {}) => {
    const ref = db.doc('holla/' + id), s = await ref.get(); if (s.exists) return false;
    await ref.set({ to, tag, text, at: now, by: 'washwatch', ...extra }); sent.push(id); return true;
  };
  for (const o of OUTS) {
    const months = [...new Set([d.slice(0, 7), yd.slice(0, 7)])];
    let checks = [];
    for (const m of months) { const q = await db.collection('wash').where('o', '==', o).where('m', '==', m).get(); checks = checks.concat(q.docs.map(x => ({ id: x.id, ...x.data() }))); }
    if (!checks.length) { log(o + ': no washroom checks yet this month, nothing to watch'); continue; } // (the morning brief still goes out below)
    const first = checks.filter(c => c.first).map(c => slotMs(c.d, c.h)).sort((a, b) => a - b)[0] || 0; // hours before the very first check are not counted
    const sup = SUP[o];
    // missed hours (only those that turned "missed" in the last 2 hours, so a late start of the watch doesn't flood the bell)
    for (const side of Object.keys(SIDES)) {
      const g = grid(checks, d, side, now);
      for (let i = 0; i < g.length; i++) {
        const x = g[i]; if (x.st !== 'missed' || x.s < first) continue;
        const missedAt = x.s + 30 * MIN; if (now - missedAt > 2 * 3600e3) continue;
        const who = onShift(people, rota, o, d, x.h), two = i > 0 && g[i - 1].st === 'missed' && g[i - 1].s >= first;
        await send(`wm_${o}_${d}_${side}_${x.h}`, [sup], two ? '🔴 Washroom · 2 missed in a row' : '🚻 Washroom check missed',
          `${SIDES[side]} washroom, ${hLabel(x.h)} check was not done by half past.${who.length ? ' On shift: ' + who.join(', ') + '.' : ' No steward on the rota for this hour.'}${two ? ` The ${hLabel(g[i - 1].h)} check was missed too. Manuel has been told.` : ''}`, { wash: `${o}_${d}_${side}_${x.h}`, red: two });
      }
    }
    // broken items reported in a check, in the last 6 hours
    for (const c of checks.filter(c => c.d === d && (c.issues || []).some(i => i.kind === 'repair') && now - (+c.at || 0) < 6 * 3600e3)) {
      const what = (c.issues || []).filter(i => i.kind === 'repair').map(i => i.what + (i.note ? ' (' + i.note + ')' : '')).join(', ');
      await send(`wb_${c.id}`, [sup], '🛠️ Washroom · something broken', `${SIDES[c.side] || ''} washroom, ${hLabel(c.h)}: ${what}. Reported by ${c.byName || 'the steward'}. The photo is in Washroom checks.`, { wash: c.id });
    }
    // the supervisor's MORNING BRIEF, at the 07:35 run (or the first run after 7am): her whole day in a few lines
    if (hourNbo >= 7) {
      let due = 0, done = 0; const missH = [];
      for (const side of Object.keys(SIDES)) for (const x of grid(checks, yd, side, now)) { if (x.s < first) continue; due++; if (x.st === 'done') done++; else missH.push(`${side === 'men' ? "Men's" : "Ladies'"} ${hLabel(x.h)}`); }
      briefs[o] = { due, done, missH };
    }
  }
  // the morning brief waits for the day close in iPOS (Manuel, 27 Dec): iPOS stays on yesterday's business date until the team
  // closes the day, and every iPOS run records the date it saw (meta/ipos posDate). No date recorded yet = the old way (after 7am).
  let meta = {}; try { const s = await db.doc('meta/ipos').get(); meta = s.exists ? s.data() : {}; } catch (e) { }
  if (hourNbo >= 7) for (const o of OUTS) {
    const pd = meta[o] && meta[o].posDate;
    if (pd && pd <= yd && pd >= addDays(yd, -3)) { // a date far back is more likely a form default than an open day, so it never blocks
      log(`${o} brief: waiting for the day close in iPOS (iPOS still on ${pd})`);
      if (hourNbo >= 8) await send(`close_${o}_${d}`, [SUP[o]], '⏳ Day close', `Yesterday (${nice(yd)}) isn't closed in iPOS yet. Please do the day close; your morning brief comes after the next iPOS update once it's closed.`, { pop: true, emoji: '⏳', title: 'Day close still open', when: nice(d), ok: 'On it' });
      continue;
    }
    try { await brief(db, o, d, yd, people, rota, briefs[o] || null, send, now); } catch (e) { log(o + ' brief: ' + e.message); }
  }
  log('washwatch: ' + (sent.length ? sent.length + ' message(s): ' + sent.join(', ') : 'nothing new'));
  return sent;
}

if (require.main === module) {
  (async () => {
    admin = require('firebase-admin'); const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
    if (!sa.project_id) throw new Error('The FIREBASE_SERVICE_ACCOUNT secret is missing or not the JSON key');
    admin.initializeApp({ credential: admin.credential.cert(sa) });
    await run(admin.firestore());
  })().catch(e => { console.error(e.message || e); process.exit(1); });
}
module.exports = { run, grid, onShift };
