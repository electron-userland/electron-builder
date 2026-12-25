---
"builder-util-runtime": minor
---

feat(win): new exports `matchPublisherName`, which matches the signer of an Authenticode signature against publisher names in distinguished name (DN) format (every attribute of an entry must equal the signer's; an entry that is not a DN never matches), and `isValidPublisherNameDn`, which tells whether a publisher name is a DN. See https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-must-be-a-distinguished-name
