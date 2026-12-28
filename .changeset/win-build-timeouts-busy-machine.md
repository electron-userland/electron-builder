---
"app-builder-lib": patch
"builder-util": patch
---

fix(win): give makensis 15 minutes instead of 4 before the build fails, and the build-time Authenticode signature read (Get-AuthenticodeSignature) 3 minutes instead of 60 s: on a build machine busy with other builds, compressing a portable executable and starting Windows PowerShell took longer and failed the build
