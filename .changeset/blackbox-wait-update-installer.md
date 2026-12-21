---
---

test(updater): on native Windows the blackbox update harness waits for the NSIS update installer to exit before it probes the installed app, fails at once with what the installer did when the old version stays, and names the exit status and run time of a failed install or uninstall
