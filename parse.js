// Reads the iPOS247 "Cashier Sales Detail" Excel export by its label text (never by fixed cell positions).
//   Total Sales  = the number on the line labelled "Total Sales:" (the gross figure)
//   Covers       = the Total line of the "Waiter Wise Sales" section (NOT #Pax)
//   Waiters      = each line of that section: name, covers, sales; spend per cover = sales ÷ covers
//   FrontOffice  = counted in the outlet totals, returned separately (not ranked)
'use strict';
let XLSX = null; // loaded only when a real file is read

const clean = v => v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
function toNum(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  const s = clean(v).replace(/KES|Ksh|KSh/gi, '').replace(/,/g, '').replace(/\s/g, '');
  if (!/^\(?-?\d+(\.\d+)?\)?$/.test(s)) return null;
  const n = parseFloat(s.replace(/[()]/g, '')); return /^\(.*\)$/.test(s) ? -n : n;
}
const isText = v => clean(v) !== '' && toNum(v) == null;

function rowsOf(buf) {
  if (!XLSX) XLSX = require('xlsx');
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: false });
  const rows = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    for (const r of XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false })) rows.push(r.map(x => (typeof x === 'string' ? x.replace(/\u00a0/g, ' ') : x)));
  }
  return rows;
}

// covers / sales column headers inside the Waiter Wise Sales section (override with env if iPOS uses other words)
const COVERS_RE = new RegExp(process.env.IPOS_COVERS_HEADER || '^(count|covers?|cover count|no\\.? ?of ?(bills|covers|guests)|bills|orders|qty|quantity)$', 'i');
const SALES_RE = new RegExp(process.env.IPOS_SALES_HEADER || '(amount|sales|gross|net|total)', 'i');
const PAX_RE = /pax/i;

function parse(buf, log = () => { }) { return parseRows(rowsOf(buf), log); }
function parseRows(rows, log = () => { }) {
  const out = { sales: null, covers: null, spc: null, waiters: [], frontOffice: null, notes: [] };

  // ---- Total Sales:
  const hits = [];
  rows.forEach((r, i) => r.forEach((v, j) => { if (/^total\s*sales\s*:?$/i.test(clean(v))) hits.push([i, j]); }));
  for (const [i, j] of hits) {
    let n = null; for (let k = j + 1; k < rows[i].length && n == null; k++) n = toNum(rows[i][k]);
    if (n == null && rows[i + 1]) n = toNum(rows[i + 1][j]);
    if (n != null) { out.sales = n; out.notes.push(`"Total Sales:" found on row ${i + 1} → ${n}`); break; }
  }
  if (out.sales == null) throw new Error('Could not find the "Total Sales:" line in the Excel file' + (hits.length ? ' (label found but no number next to it)' : ''));
  if (hits.length > 1) out.notes.push(`"Total Sales:" appears ${hits.length} times; the first one with a number was used`);

  // ---- Waiter Wise Sales: covers = its Total line. In the real export the sections have no column headings:
  //      each line is  name | count | amount  and the section ends at the next title line.
  const wsec = section(rows, /waiter\s*wise\s*sales/i, log);
  if (!wsec || !wsec.total) {
    // no sales yet in the business day (e.g. Wilson early morning): iPOS leaves the section out, so it is zero, not an error
    if (!out.sales) { out.sales = 0; out.covers = 0; out.spc = null; out.empty = true; out.source = 'none'; out.items = []; out.notes.push('No sales yet in this business day, so no Waiter Wise Sales section: counted as 0'); return out; }
    if (!wsec) throw new Error('Could not find the "Waiter Wise Sales" section (is it ticked in the report options?)');
    throw new Error('Could not find the Total line at the end of "Waiter Wise Sales"');
  }
  out.covers = wsec.total.count; out.notes.push(`Waiter Wise Sales Total: covers ${wsec.total.count}, sales ${wsec.total.amount}`);
  // the people: Waiter Wise Sales, or User Wise Sales when every waiter line is "-N/A-" (orders not tagged with a waiter)
  const real = l => !/^-?\s*n\/?a\s*-?$/i.test(l.name);
  let people = wsec.lines, from = 'Waiter Wise Sales';
  if (!people.some(real)) {
    const usec = section(rows, /user\s*wise\s*sales/i, log);
    if (usec && usec.lines.some(real)) { people = usec.lines; from = 'User Wise Sales'; out.notes.push('Waiter Wise Sales has no waiter names (all "-N/A-"), so the per-person list comes from User Wise Sales'); }
    else out.notes.push('Waiter Wise Sales has no waiter names (all "-N/A-") and there is no User Wise Sales list with names');
  }
  out.source = from;
  for (const l of people) {
    const w = { name: l.name, covers: l.count || 0, sales: l.amount || 0 }; w.spc = w.covers ? w.sales / w.covers : null;
    if (/front\s*office/i.test(l.name) || /^frontoffice$/i.test(l.name.replace(/\s/g, ''))) out.frontOffice = w;
    else if (!real(l)) out.notAssigned = w;
    else out.waiters.push(w);
  }
  const sumCov = people.reduce((x, l) => x + (l.count || 0), 0);
  if (Math.abs(sumCov - wsec.total.count) > 0.5) out.notes.push(`Check: the ${from} lines add up to ${sumCov} covers but the Waiter Wise Total says ${wsec.total.count}`);
  out.spc = out.covers ? out.sales / out.covers : null;
  // ---- Menu Item: pieces sold per item (whole outlet), for the upsell of the day and the item list
  try {
    const msec = section(rows, /^menu\s*items?$/i, log);
    out.items = msec ? msec.lines.filter(l => l.name && l.count != null).map(l => ({ name: l.name, qty: l.count, amount: l.amount || 0 })) : [];
    if (msec) out.notes.push(`Menu Item: ${out.items.length} items`);
  } catch (e) { out.items = []; }
  return out;
}

// one titled section: lines of  name | numbers…  up to its Total line (or the next title line)
function section(rows, titleRe, log = () => { }) {
  const start = rows.findIndex(r => r.some(v => titleRe.test(clean(v))) && !r.some(v => toNum(v) != null));
  if (start < 0) return null;
  let hdr = null; const lines = []; let total = null;
  for (let i = start + 1; i < rows.length; i++) {
    const r = rows[i], texts = r.filter(isText).map(clean), nums = r.map(toNum).filter(v => v != null);
    if (!texts.length && !nums.length) continue;
    if (/^-+\s*end\s*-+$/i.test(texts[0] || '')) break;
    if (!nums.length) { if (texts.length >= 2 && !hdr && !lines.length) { hdr = r.map(clean); log('section headings: ' + JSON.stringify(texts)); continue; } break; } // next title
    const line = { name: texts[0] || '', count: nums.length >= 2 ? nums[0] : null, amount: nums[nums.length - 1] };
    if (hdr) { // a section with headings: use them
      const cCov = hdr.findIndex(h => COVERS_RE.test(h) && !PAX_RE.test(h)); if (cCov >= 0 && toNum(r[cCov]) != null) line.count = toNum(r[cCov]);
    }
    if (/^(grand\s*)?total\b/i.test(line.name)) { total = line; break; }
    lines.push(line);
  }
  return { lines, total };
}

// ---- the "Hourly Sales" report (Reports › Sales Report › Hourly Sales, seen 22 Dec 2026):
//   one line per hour "07:00 - 08:00", then Count (= covers) and Value (= sales), and a Total line.
//   Meals use Manuel's times: breakfast 3am–noon, lunch noon–6pm, dinner 6pm–3am.
function parseHourlyRows(rows) {
  const hours = Array.from({ length: 24 }, (_, h) => ({ h, covers: 0, sales: 0 })); let total = null, seen = 0;
  for (const r of rows) {
    const cells = r.map(clean), i = cells.findIndex(c => /^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(c));
    const nums = r.map(toNum).filter((v, k) => v != null && k !== i);
    if (i >= 0 && nums.length >= 2) { const h = parseInt(cells[i], 10) % 24; hours[h].covers += nums[nums.length - 2]; hours[h].sales += nums[nums.length - 1]; seen++; continue; }
    if (cells.some(c => /^total$/i.test(c)) && nums.length >= 2) total = { covers: nums[nums.length - 2], sales: nums[nums.length - 1] };
  }
  const meal = h => (h >= 3 && h < 12) ? 'B' : (h >= 12 && h < 18) ? 'L' : 'D';
  const meals = { B: { covers: 0, sales: 0 }, L: { covers: 0, sales: 0 }, D: { covers: 0, sales: 0 } };
  hours.forEach(x => { meals[meal(x.h)].covers += x.covers; meals[meal(x.h)].sales += x.sales; });
  const sum = hours.reduce((a, x) => ({ covers: a.covers + x.covers, sales: a.sales + x.sales }), { covers: 0, sales: 0 });
  const notes = [`hourly: ${seen} hour lines read · covers ${sum.covers} · sales ${Math.round(sum.sales)}`];
  if (total && (Math.abs(total.sales - sum.sales) > 1 || Math.abs(total.covers - sum.covers) > 0.5)) notes.push(`hourly: the Total line (${total.covers} · ${total.sales}) differs from the sum of the hours`);
  return { hours, meals, total: total || sum, lines: seen, notes };
}
const parseHourly = buf => parseHourlyRows(rowsOf(buf));
module.exports = { parse, parseRows, rowsOf, toNum, section, parseHourly, parseHourlyRows };
