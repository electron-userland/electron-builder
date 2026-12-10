---
"app-builder-lib": patch
---

fix(nsis): installers and uninstallers no longer end with exit code `0xC0000374` (`-1073740940`) where Windows terminates a process on heap corruption. `${StdUtils.GetParameter}`, `${StdUtils.TestParameter}` and the command-line flags built on them (`${isUpdated}` and the others) are now read in script (`CommandLineToArgvW`) instead of with the argument parser of the StdUtils plugin, which frees memory of the C runtime when NSIS unloads the plugin on exit; a custom `installer.nsh` that uses these macros is fixed by a rebuild, with every NSIS toolset. An update also continues when the installed version's uninstaller, built by an earlier electron-builder version, removed that version and its process then died: before, the installer stopped with "Failed to uninstall old application files" and left the app uninstalled (#10721)
