---
---

test(mac): install the pkg the way a device management tool does (`sudo env -i … installer -pkg … -target /`) and check the receipt, the installed Info.plist, the postinstall environment, an upgrade over a running copy, a downgrade, relocation onto a stray copy and a prerelease version; signature, trusted timestamp and staple checks run only with signing credentials
