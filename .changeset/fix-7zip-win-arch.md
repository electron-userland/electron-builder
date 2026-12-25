---
"app-builder-lib": patch
---

fix: the 7-Zip toolset (1.0.1 and later) ships the 7za.exe of each Windows arch, so 7-Zip can use more than 1.75 GiB of memory and LZMA2 multithreading on win-x64/win-arm64 hosts.
