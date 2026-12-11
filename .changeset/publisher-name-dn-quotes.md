---
"builder-util-runtime": major
"app-builder-lib": major
"electron-updater": major
---

fix(win)!: inside a quoted value of a Windows `publisherName` or certificate subject, `""` is one quote, as Windows writes it: a `publisherName` matches a value that holds a quote only when it is written with the quote (`CN="Acme ""Corp"""` for the common name `Acme "Corp"`), the `publisherName` derived from a certificate-store certificate keeps the quotes of its common name, and a backslash at the end of a distinguished name is a character of its last value. See https://www.electron.build/docs/migration/v27-build-changes#windows-publishername-value-syntax
