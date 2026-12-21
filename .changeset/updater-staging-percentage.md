---
"electron-updater": patch
---

fix(updater): a `stagingPercentage` written as a string in an unsigned `latest*.yml`, such as `"10%"`, rolls the update out to that percentage of users; an empty or non-numeric value means no staged rollout
