# Kozi · iPOS247 sync

Pulls Kozi JKIA and Kozi Wilson sales, covers and waiter figures from iPOS247 into the Kozi F&B board (kozi-fb.web.app).
Runs on GitHub Actions (free) at 07:00, 09:00, 12:00, 15:00, 19:00, 21:00, 00:00 and 03:00 Nairobi time.
Firebase stays on the free Spark plan: no Cloud Functions are used.

## Files
| File | What it does |
|---|---|
| `.github/workflows/ipos-sync.yml` | The schedule, the "Run workflow" button, and the job |
| `sync.js` | Logs in to iPOS247, runs Cashier Sales Detail twice per outlet, saves to Firebase |
| `parse.js` | Reads the Excel file by label text: "Total Sales:", the Waiter Wise Sales Total line, each waiter, FrontOffice |
| `test-parse.js` | `npm test`: checks the reader on a made-up report |
| `package.json` | The three libraries the job needs |

## Secrets (Settings → Secrets and variables → Actions → New repository secret)
`FIREBASE_SERVICE_ACCOUNT` (the whole .json key) · `IPOS_JKIA_USER` · `IPOS_JKIA_PASS` · `IPOS_JKIA_CODE` · `IPOS_WILSON_USER` · `IPOS_WILSON_PASS` · `IPOS_WILSON_CODE`

## Optional variables (same page, Variables tab) — only if the first test says so
`IPOS_JKIA_OUTLET` (default `Kozi Suites`) · `IPOS_WILSON_OUTLET` (default `Kozi Wilson`) · `IPOS_DATE_FORMAT` (default `dd/MM/yyyy`) · `IPOS_COVERS_HEADER` (the heading of the covers column in Waiter Wise Sales)

## What it writes in Firebase
- `ipos/{OUTLET}_{date}` and `ipos/{OUTLET}_MTD_{month}`: total sales, covers, spend per cover, waiter list, time pulled, run type, live/closed
- the board's cells: SALES & OCCUPANCY C (JKIA) / G (Wilson) and CURRENT VS EXPECTED O / P for the business date
- `ipos_runs`: one line per outlet per run (time, success/fail, error) · `meta/ipos`: last good time and last error per outlet
