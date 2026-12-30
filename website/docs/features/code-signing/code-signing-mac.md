# Code Signing for macOS

macOS code signing runs once the configuration selects a signing identity — by name, through the `CSC_*` environment variables, or by opting in to the keychain search. electron-builder signs the app along with its nested frameworks, helpers, and any installer it produces, so Gatekeeper will allow it to run.

electron-builder selects the signing identity from the configuration only:

- **A named identity** (`mac.sign.identity`, or the `CSC_NAME` environment variable) is looked up in the keychain it creates from `CSC_LINK`, else in the keychain `CSC_KEYCHAIN` names, else across your keychain search list.
- **A keychain** (`CSC_LINK`, or `CSC_KEYCHAIN`) without a named identity: electron-builder signs with the first valid identity of the required type in that keychain.
- **`CSC_IDENTITY_AUTO_DISCOVERY=true`** without either: electron-builder signs with the first valid identity of the required type across your keychain search list.

Otherwise the app, the DMG and the `pkg` installer are built unsigned (a custom `mac.sign` signer is called without an identity), and the build warns once with these options. `CSC_IDENTITY_AUTO_DISCOVERY=false` turns the keychain search off, also in the keychain of `CSC_LINK` or `CSC_KEYCHAIN`, so only a named identity is signed with.

When no identity is named, a Developer ID build without a `Developer ID Application` identity falls back to the first other valid code-signing identity, such as a custom certificate, but never to an `Apple Development` or `Mac Developer` identity; skipping an `Apple Development` identity warns once. Name the identity in `mac.sign.identity` (or `CSC_NAME`) to pin it.

If no valid certificate is found, or the configuration selects none, signing is skipped for all architectures — electron-builder does **not** apply an ad-hoc signature automatically. To opt in to ad-hoc signing explicitly, set `mac.sign.identity` to `"-"` (see [Signing options](#signing-options) below).

:::tip
See article [Notarizing your Electron application](https://kilianvalkhof.com/2019/electron/notarizing-your-electron-application/).
:::

## How to Export Certificate on macOS

Export your certificate from Keychain Access as a `.p12` file — see [Apple's guide to exporting Keychain items](https://support.apple.com/guide/keychain-access/import-and-export-keychain-items-kyca35961/mac).

Which certificate to export depends on your electron-builder target:

| Certificate Type | Use |
|---|---|
| `Developer ID Application` | macOS direct distribution |
| `Developer ID Application` + `Developer ID Installer` | macOS PKG installer (`pkg` target) |
| `3rd Party Mac Developer Installer` + `Apple Distribution` | Mac App Store (`mas` target) |
| `Apple Development` or `Mac Developer` | Local MAS testing (`mas-dev` target) — also requires a provisioning profile in the working directory |

You can export multiple certificates into one `.p12` file. All selected certificates are imported into the temporary keychain on CI.

## Signing Options

The `mac.sign.identity` configuration controls how (or whether) the app is signed:

| Value | Behavior |
|---|---|
| Not set (default) | Uses the identity `CSC_NAME` names; without it, electron-builder searches the keychain of `CSC_LINK` or `CSC_KEYCHAIN`, or with `CSC_IDENTITY_AUTO_DISCOVERY=true` your keychain search list, as described above. Signing is skipped if none is found or none of them is set |
| `null` | Signing is skipped entirely |
| `"-"` | Ad-hoc signing — see caveats below |
| Certificate name | Uses that specific certificate from the keychain |

To skip signing, leave all `CSC_*` environment variables unset (or set `CSC_IDENTITY_AUTO_DISCOVERY=false` with no identity named), or set `mac.sign.identity` to `null` in your config (CLI: `-c.mac.sign.identity=null`).

## Ad-hoc Signing (`mac.sign.identity: "-"`)

Ad-hoc signing applies a self-generated signature with no Apple Team ID. It is useful for local development when you do not have a Developer ID certificate. Because Electron's pre-built frameworks carry Apple's Team ID, library validation would reject them, so ad-hoc builds need the [`com.apple.security.cs.disable-library-validation`](https://developer.apple.com/documentation/BundleResources/Entitlements/com.apple.security.cs.disable-library-validation) entitlement to launch at all.

electron-builder handles this for you: when `mac.sign.identity` is `"-"` and hardened runtime is enabled, it signs the app **and** its nested binaries with a built-in ad-hoc entitlements file that grants `allow-jit` and `disable-library-validation`. This applies only to ad-hoc builds — builds signed with a real identity keep library validation on.

If you supply your own `build/entitlements.mac.plist`, it replaces that default for the app bundle (nested binaries keep the built-in ad-hoc file unless you also supply `build/entitlements.mac.inherit.plist`), so add `disable-library-validation` to it yourself; electron-builder warns at build time if it is missing. Alternatively, set `mac.sign.hardenedRuntime: false` — this disables hardened runtime entirely and weakens security protections.

:::warning[Ad-hoc signing caveats]
The following issues can occur when using ad-hoc signing (`mac.sign.identity: "-"`) with the default `mac.sign.hardenedRuntime: true`:

* **App launch failure** — crash report contains `[framework] not valid for use in process: mapping process and mapped file (non-platform) have different Team IDs`: your own entitlements file is overriding the built-in ad-hoc default; add the [`com.apple.security.cs.disable-library-validation`](https://developer.apple.com/documentation/BundleResources/Entitlements/com.apple.security.cs.disable-library-validation) entitlement to it.
* **Electron Framework crash**: add the [`com.apple.security.cs.allow-jit`](https://developer.apple.com/documentation/BundleResources/Entitlements/com.apple.security.cs.allow-jit) entitlement, which Electron requires.
* **Sensor or sensitive-data access failures**: add the [appropriate entitlement](https://developer.apple.com/documentation/Security/hardened-runtime#Resource-Access) for the resource you need.
:::

:::tip[Local development without a certificate]
Setting `mac.sign.identity` to `null` (or leaving signing unconfigured with no certificate in the keychain) skips signing entirely. On Apple Silicon, unsigned apps can still be run locally by approving them in **System Settings → Privacy & Security**.
:::

## Local Development vs. CI/Production

| Scenario | Recommended approach |
|---|---|
| Local dev, no certificate | Leave identity unconfigured or set `mac.sign.identity: null` |
| Local dev, want a runnable ad-hoc build | `mac.sign.identity: "-"` — the required `com.apple.security.cs.disable-library-validation` entitlement is applied automatically |
| CI/production distribution | Configure a Developer ID certificate via `CSC_LINK` / keychain |

## Code Signing and Notarization Tutorial
Thank you to a community member for putting this together.

<iframe width="560" height="315" src="https://www.youtube.com/embed/hYBLfjT57hU?si=lADhxKdYM_5mHsPo" title="MacOS Code Signing in Electron" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>