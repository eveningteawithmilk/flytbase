# Live Incident Response — Black-Box Playwright Tester

This standalone test suite lives inside `tester/` and checks the running app against the two requirements PDFs in `docs/`, without reading or modifying app source code.

## Prerequisites
- Running app at `http://localhost:4010` (Cockpit) and `http://localhost:4000` (Backend + Control API)
- Node.js 20+

## Setup
```powershell
cd tester
npm install
npx playwright install chromium
```

## Run
```powershell
npm test
```

## Reports and evidence
- `tester/report.md` — single summary report saying **HEALTHY** or listing problems found
- `tester/report.json` — machine-readable report
- On failure:
  - Screenshot (`tester/artifacts/<scenario>/failure.png` and Playwright `test-results/`)
  - Trace (`tester/test-results/.../trace.zip` — open with `npx playwright show-trace <path>`)
  - Plain-English reproduction steps (`tester/artifacts/<scenario>/repro.md`)

## Scenarios
1. Two people join (with double-click) and each appears exactly once.
2. Cut power to Drone 1: confirms both start `live`, Drone 1 stops showing `live` (retaining last position + growing age) while Drone 2 stays `live`, then recovers cleanly after clearing the fault.
3. Refuse socket connections: confirms data starts `live`, nothing says `live` during the fault, then recovers cleanly after clearing the fault.
4. Private message privacy: confirms Bob receives it, and Carol never sees it in UI, event log, raw WebSocket frames, or public API JSON.
5. Moved pin: confirms both participants see exactly one pin at `v2` at the new coordinates.
