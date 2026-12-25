---
title: "Deep Links and File Associations"
---

`protocols` lets links such as `myapp://open/42` start your app, and `fileAssociations` lets files with your extension open in it:

```yaml
protocols:
  - name: My App link
    schemes: [myapp]
fileAssociations:
  - ext: myext                      # without the period
    description: My App document
    mimeType: application/x-myapp   # needed on Linux
```

Both can also be set under `mac`, `win` or `linux`; those entries are added to the top-level ones. Write schemes and extensions in lower case: the [AppX and MSIX manifest](https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-uap-filetypeassociation) requires it for file types. All fields are in the [configuration reference](../configuration.md#base-configuration).

## What each target registers {#targets}

| Target | `protocols` | `fileAssociations` |
| --- | --- | --- |
| macOS, all targets | Yes, in `Info.plist` | Yes, in `Info.plist` |
| `nsis`, `nsis-web`, `msiWrapped` | **No** | Yes |
| `msi` | **No** | Yes |
| `appx`, `msix` | Yes, in the manifest | Yes, in the manifest: only `ext` is used |
| `squirrel` | **No** | **No** |
| `portable`, and archives and `dir` on Windows | **No** | **No** |
| `deb`, `rpm`, `pacman` and the other fpm packages | Yes, in the desktop entry | Entries with a `mimeType` |
| `flatpak` | Yes, in the desktop entry | Entries with a `mimeType` |
| `snap` | Yes, in the desktop entry | Entries with a `mimeType`, but the package does not declare the type: an extension the system does not know stays unknown |
| `AppImage` | Only after [desktop integration](../appimage.md#desktop-integration) | Entries with a `mimeType`, only after desktop integration |
| Archives and `dir` on Linux | **No** | **No** |

An NSIS installer registers file associations for the current user, or for all users when it installs per machine.

If the user picked another app for the type or the link, that choice stays.

## Links on Windows {#windows-links}

The NSIS, MSI and Squirrel.Windows installers do not register URL schemes, so the app does it with [`app.setAsDefaultProtocolClient`](https://www.electronjs.org/docs/latest/api/app#appsetasdefaultprotocolclientprotocol-path-args), as in the [example](#example). Keep in mind:

- Links work only after the app has started once, and only for the user who started it: the entry is written to `HKEY_CURRENT_USER\Software\Classes`.
- Call it at every start, so that the entry follows the app when its path changes.
- Uninstalling the app leaves the entry behind.
- Do not call it in a `portable` build, as the example checks with [`PORTABLE_EXECUTABLE_FILE`](../nsis.md#portable): the running executable is in a temporary directory that is deleted when the app quits.
- In an AppX or MSIX package the call has no effect outside the app. `protocols` does the work there.

With NSIS, the installer can write the entry instead. Links then work before the first start, for all users after a per-machine installation, and the uninstaller removes the entry. Add this to [`build/installer.nsh`](../nsis.md#custom-nsis-script) and leave out the call in the app:

```nsis
!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\myapp" "" "URL:My App link"
  WriteRegStr SHELL_CONTEXT "Software\Classes\myapp" "URL Protocol" ""
  WriteRegStr SHELL_CONTEXT "Software\Classes\myapp\shell\open\command" "" '"$appExe" "%1"'
!macroend

!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "Software\Classes\myapp"
!macroend
```

## Receive the link or file {#example}

- **macOS** sends the [`open-url`](https://www.electronjs.org/docs/latest/api/app#event-open-url-macos) and [`open-file`](https://www.electronjs.org/docs/latest/api/app#event-open-file-macos) events, whether or not the app was running.
- **Windows and Linux** start the app with the URL or the path as an argument, in `process.argv`. If the app is already running, this starts a second process. With the [single instance lock](https://www.electronjs.org/docs/latest/api/app#apprequestsingleinstancelockadditionaldata) that process quits, and the running one gets its arguments in the [`second-instance`](https://www.electronjs.org/docs/latest/api/app#event-second-instance) event, where Chromium can add switches or change the order.

A complete main process:

```js
const { app, BrowserWindow } = require("electron")
const path = require("node:path")
const { fileURLToPath } = require("node:url")

const SCHEME = "myapp"
const EXTENSION = ".myext"

let window = null
let pending = null // opened before the window is ready

// The URL or the file among the command line arguments, which also hold switches and, in development, the app path.
function openFromArgv(argv, cwd) {
  for (const arg of argv.slice(1)) {
    if (arg.toLowerCase().startsWith(`${SCHEME}:`)) {
      return open(arg)
    }
    if (!arg.startsWith("-") && arg.toLowerCase().endsWith(EXTENSION)) {
      // Linux desktops can pass a local file as a file: URL
      return open(arg.startsWith("file:") ? fileURLToPath(arg) : path.resolve(cwd, arg))
    }
  }
}

function open(target) {
  if (window == null) {
    pending = target
    return
  }
  if (window.isMinimized()) {
    window.restore()
  }
  window.focus()
  // any website or program can send a URL: check it before you act on it
  console.log("open", target)
}

// macOS: register both before "ready", or the event that starts the app is lost
app.on("open-url", (event, url) => {
  event.preventDefault()
  open(url)
})
app.on("open-file", (event, file) => {
  event.preventDefault()
  open(file)
})

if (!app.requestSingleInstanceLock()) {
  app.quit() // the running instance gets "second-instance"
} else {
  if (process.platform === "win32" && app.isPackaged && process.env.PORTABLE_EXECUTABLE_FILE == null) {
    app.setAsDefaultProtocolClient(SCHEME)
  }
  // Windows and Linux: the app is already running
  app.on("second-instance", (_event, argv, cwd) => openFromArgv(argv, cwd))
  // Windows and Linux: the app was started to open something
  openFromArgv(process.argv, process.cwd())

  app.whenReady().then(async () => {
    const mainWindow = new BrowserWindow()
    await mainWindow.loadFile("index.html")
    window = mainWindow
    if (pending != null) {
      open(pending)
    }
  })
}
```

## Test it

Install the packaged app, then open a link:

```shell
open "myapp://open/42"        # macOS
start "" "myapp://open/42"    # Windows (cmd)
xdg-open "myapp://open/42"    # Linux
```

In development links do not reach the app. macOS and Linux need the packaged app; for Windows, see Electron's [deep link tutorial](https://www.electronjs.org/docs/latest/tutorial/launch-app-from-url-in-another-app).
