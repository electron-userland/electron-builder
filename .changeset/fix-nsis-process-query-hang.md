---
"app-builder-lib": patch
---

fix(nsis): the running-app check ends a PowerShell command after 30 seconds without output (`APP_PROCESS_QUERY_TIMEOUT`), and its commands write no output apart from error messages of the termination command. It cancels with exit code 2 and a check-failed message, also in silent updates, when a PowerShell availability probe times out or the PowerShell process query fails, times out or cannot start. A path-filtered termination is followed by another process check and the force/retry loop, also when it times out or cannot start. An availability probe that fails without timing out, also when PowerShell crashes at startup, selects the tasklist fallback. `KILL_PROCESS` passes its force flag to `Stop-Process` (`-Force`) and to `taskkill` (`/F`), and restores the registers and the stack. With Windows PowerShell 5.1, the check finds a single matching process, as it counts the query results as an array.
