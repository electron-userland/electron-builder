---
"app-builder-lib": patch
---

fix(nsis): end a PowerShell command of the process checks after 30 seconds without output (`APP_PROCESS_QUERY_TIMEOUT`); the commands write no output apart from error messages of the termination command. Cancel with exit code 2 and a check-failed message when a PowerShell availability probe times out or the PowerShell process query fails, times out or cannot start, including in silent updates. Keep every path-filtered termination result, a timeout and a launch error included, in the existing process recheck and force/retry loop. Keep the existing tasklist fallback when an availability probe fails without timing out, including when PowerShell crashes at startup. Preserve forced termination and the NSIS register stack. Detect a single matching process correctly on Windows PowerShell 5.1 by counting the query results as an array.
