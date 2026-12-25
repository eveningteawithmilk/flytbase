# Failure: 3-socket-refuse

**Problem:** Nothing may still say live while sockets are refused

Nothing may still say live while sockets are refused

[2mexpect([22m[31mreceived[39m[2m).[22mtoEqual[2m([22m[32mexpected[39m[2m) // deep equality[22m

[32m- Expected  - 2[39m
[31m+ Received  + 2[39m

[2m  Object {[22m
[32m-   "liveBadgeCount": 0,[39m
[32m-   "liveDroneCount": 0,[39m
[31m+   "liveBadgeCount": 6,[39m
[31m+   "liveDroneCount": 4,[39m
[2m  }[22m

Call Log:
- Timeout 12000ms exceeded while waiting on the predicate

## Steps to reproduce
1. Start an incident and join as "Alice".
2. Confirm live badges are present (participant & drone) BEFORE injecting socket-refuse.
3. Inject socket-refuse fault via POST /api/control/fault.
4. Confirm ZERO visible badges on screen say "live" and no drone marker says "live".
5. Clear faults and confirm the app recovers back to "live" with no duplicate participants.

**Screenshot:** `D:\flytbase-ahc-swe-qa-hackathon\tester\artifacts\3-socket-refuse\failure.png`
