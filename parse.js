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

  // ---- Waiter Wise Sales section
  const start = rows.findIndex(r => r.some(v => /waiter\s*wise\s*sales/i.test(clean(v))));
  if (start < 0) throw new Error('Could not find the "Waiter Wise Sales" section (is it ticked in the report options?)');
  let hdr = -1;
  for (let i = start; i < Math.min(rows.length, start + 6); i++) { const t = rows[i].filter(isText).length; if (t >= 2 && rows[i].some(v => SALES_RE.test(clean(v)))) { hdr = i; break; } }
  if (hdr < 0) throw new Error('Found "Waiter Wise Sales" but not its column headings');
  const H = rows[hdr].map(clean);
  log('Waiter Wise Sales headings: ' + JSON.stringify(H.filter(Boolean)));
  let cCov = H.findIndex(h => COVERS_RE.test(h) && !PAX_RE.test(h));
  let cSal = -1; for (let j = H.length - 1; j >= 0; j--) if (SALES_RE.test(H[j]) && !PAX_RE.test(H[j]) && j !== cCov) { cSal = j; break; }
  let cName = H.findIndex(h => /waiter|name|server|staff/i.test(h)); if (cName < 0) cName = rows[hdr + 1] ? rows[hdr + 1].findIndex(isText) : 0;
  if (cCov < 0) throw new Error('In "Waiter Wise Sales" there is no covers column. Headings found: ' + H.filter(Boolean).join(' | ') + '. Set the GitHub secret IPOS_COVERS_HEADER to the right heading.');
  if (cSal < 0) throw new Error('In "Waiter Wise Sales" there is no sales/amount column. Headings: ' + H.filter(Boolean).join(' | '));
  out.notes.push(`Waiter columns: name="${H[cName] || '(first text)'}" covers="${H[cCov]}" sales="${H[cSal]}"`);

  let total = null;
  for (let i = hdr + 1; i < rows.length; i++) {
    const r = rows[i]; const name = clean(r[cName]) || clean(r.find(isText));
    if (!r.some(v => clean(v) !== '')) continue;
    if (/wise\s*sales|^user\b|^payment|^category|^discount|^tax/i.test(name) && !/^total/i.test(name)) break; // next section
    const cov = toNum(r[cCov]), sal = toNum(r[cSal]);
    if (/^(grand\s*)?total\b/i.test(name) || (!name && cov != null && sal != null && i > hdr + 1)) { total = { covers: cov, sales: sal, row: i + 1 }; break; }
    if (!name || (cov == null && sal == null)) continue;
    const w = { name, covers: cov || 0, sales: sal || 0 }; w.spc = w.covers ? w.sales / w.covers : null;
    if (/front\s*office/i.test(name.replace(/\s+/g, ' ')) || /^frontoffice$/i.test(name.replace(/\s/g, ''))) out.frontOffice = w; else out.waiters.push(w);
  }
  if (!total) throw new Error('Could not find the Total line at the end of "Waiter Wise Sales"');
  out.covers = total.covers; out.notes.push(`Waiter Wise Total on row ${total.row}: covers ${total.covers}, sales ${total.sales}`);
  const sumCov = out.waiters.reduce((a, w) => a + w.covers, 0) + (out.frontOffice ? out.frontOffice.covers : 0);
  if (Math.abs(sumCov - total.covers) > 0.5) out.notes.push(`Check: waiter lines add up to ${sumCov} covers but the Total line says ${total.covers}`);
  out.spc = out.covers ? out.sales / out.covers : null;
  return out;
}

module.exports = { parse, parseRows, rowsOf, toNum };
