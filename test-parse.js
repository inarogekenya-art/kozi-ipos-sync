// Checks the reader on a made-up report laid out like a Cashier Sales Detail export.  node test-parse.js
const { parseRows } = require('./parse');
const rows = [
  ['Kozi Suites Limited'], ['Cashier Sales Detail'], ['From : 01/12/2026  To : 17/12/2026', null, null, 'Outlet : Kozi Suites'],
  [], ['Category Summary'], ['Category', null, 'Qty', 'Amount'], ['Food', null, 812, '1,245,300.00'], ['Beverage', null, 640, 512,400], ['Total', null, 1452, 1757700],
  [], [null, 'Total Sales:', null, '1,757,700.00'], [null, 'Discount:', null, '12,500.00'], [null, 'Net Sales:', null, '1,745,200.00'],
  [], ['Waiter Wise Sales'], ['Waiter Name', '#Pax', 'Count', 'Amount'],
  ['Stacy Mwikali', 140, 120, '310,500.00'], ['Jackilne Ouma', 98, 90, '215,000.00'], ['Esther Karuga', 150, 133, '402,900.00'],
  ['FrontOffice', 300, 290, '829,300.00'], ['Total', 688, 633, '1,757,700.00'],
  [], ['User Wise Sales'], ['User', 'Amount'], ['KOZIREPORTS', 0],
];
const r = parseRows(rows, m => console.log('  log:', m));
console.log(r.notes.join('\n'));
const ok = r.sales === 1757700 && r.covers === 633 && r.waiters.length === 3 && r.frontOffice && r.frontOffice.covers === 290 && Math.round(r.spc) === 2777;
console.log({ sales: r.sales, covers: r.covers, spc: Math.round(r.spc), waiters: r.waiters.map(w => `${w.name} ${w.sales}/${w.covers}=${Math.round(w.spc)}`), frontOffice: r.frontOffice });
console.log(ok ? 'PASS' : 'FAIL'); process.exitCode = ok ? 0 : 1;
