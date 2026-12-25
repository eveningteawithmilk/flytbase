# Test Report: HEALTHY

- **Run time:** 2026-12-25T12:53:37.137Z
- **Duration:** 113.3s
- **Passed:** 5 / 5
- **Failed:** 0

## Scenarios

| # | Scenario | Status | Time |
|---|---|---|---|
| 1 | 1. Two people join and each appears exactly once | PASS | 25.3s |
| 2 | 2. Cut power to Drone 1: it stops showing live, Drone 2 stays live, then recovers | PASS | 14.8s |
| 3 | 3. Refuse socket connections: nothing may still say live, then recovers cleanly | PASS | 8.0s |
| 4 | 4. Private message is never visible to a third person (UI, event log, WebSocket frames, and API) | PASS | 40.8s |
| 5 | 5. Moved pin appears once, in its new place, for everyone | PASS | 22.5s |
