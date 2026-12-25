---
"builder-util": patch
---

fix(builder-util): the `cause` of an `ExecError` keeps the `code`, `errno`, `syscall`, `path`, `signal` and `killed` of the failed process, and its message, stack and `cmd` are redacted like the `ExecError` message
