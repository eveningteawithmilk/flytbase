# Test Report: PROBLEMS FOUND

- **Run time:** 2026-12-25T12:21:34.976Z
- **Duration:** 136.7s
- **Passed:** 4 / 5
- **Failed:** 1

## Scenarios

| # | Scenario | Status | Time |
|---|---|---|---|
| 1 | 1. Two people join and each appears exactly once | PASS | 21.7s |
| 2 | 2. Cut power to Drone 1: it stops showing live, Drone 2 stays live, then recovers | PASS | 17.3s |
| 3 | 3. Refuse socket connections: nothing may still say live, then recovers cleanly | FAIL | 23.5s |
| 4 | 4. Private message is never visible to a third person (UI, event log, WebSocket frames, and API) | PASS | 49.2s |
| 5 | 5. Moved pin appears once, in its new place, for everyone | PASS | 20.6s |

## Problems

### 3. Refuse socket connections: nothing may still say live, then recovers cleanly

```text
Error: Nothing may still say live while sockets are refused

Nothing may still say live while sockets are refused

expect(received).toEqual(expected) // deep equality

- Expected  - 2
+ Received  + 2

  Object {
-   "liveBadgeCount": 0,
-   "liveDroneCount": 0,
+   "liveBadgeCount": 6,
+   "liveDroneCount": 4,
  }

Call Log:
- Timeout 12000ms exceeded while waiting on the predicate
```

- **Screenshot:** `D:\flytbase-ahc-swe-qa-hackathon\tester\test-results\incidents-3-Refuse-socket--1d025--live-then-recovers-cleanly\test-failed-1.png`
- **Trace:** `D:\flytbase-ahc-swe-qa-hackathon\tester\test-results\incidents-3-Refuse-socket--1d025--live-then-recovers-cleanly\trace.zip`
- **Steps to reproduce:** `D:\flytbase-ahc-swe-qa-hackathon\tester\test-results\incidents-3-Refuse-socket--1d025--live-then-recovers-cleanly\attachments\repro-2b327606f7f31dfc7737b1f61d8e2b306252e5de.md`
