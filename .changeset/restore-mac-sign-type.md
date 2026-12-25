---
"app-builder-lib": patch
---

fix(mac): `mac.sign.type: "development"` (also on `mas` / `masDev`) selects development certificates (`Mac Developer` / `Apple Development`) and embeds matching development provisioning profiles on any mac build flavor. Unset, `sign.type` is derived from the target (`mas-dev` → `development`, otherwise `distribution`), and a `mas` build with `sign.type: "development"` skips the MAS `.pkg` installer.
