---
"app-builder-lib": patch
---

fix(nsis): add a 30-second inactivity timeout to PowerShell process checks. Cancel with exit code 2 and a check-failed message when a PowerShell availability probe times out, a process query fails, or path-filtered termination times out or cannot start, including in silent updates. Keep numeric termination results in the existing process recheck and force/retry loop. Keep the existing tasklist fallback when an availability probe fails without timing out, including when PowerShell crashes at startup. Preserve forced termination and the NSIS register stack. Detect a single matching process correctly on Windows PowerShell 5.1 by counting the query results as an array.
