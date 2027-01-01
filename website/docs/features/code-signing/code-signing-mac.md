# Code Signing for macOS

macOS code signing runs once the configuration lists where to look up the signing identity, in `mac.sign.allowedCredentials`. electron-builder signs the app along with its nested frameworks, helpers, and any installer it produces, so Gatekeeper will allow it to run.

## Identity Sources {#identity-sources}

electron-builder looks up the signing identity only in the sources `mac.sign.allowedCredentials` lists:

| Source | Where the identity is looked up |
|---|---|
| `CSC_LINK` | The temporary keychain electron-builder creates from the certificate of `cscLink` / `CSC_LINK` (and `cscInstallerLink` / `CSC_INSTALLER_LINK`) |
| `CSC_KEYCHAIN` | The keychain the `CSC_KEYCHAIN` environment variable names |
| `keychainSearchList` | The keychain search list of the build machine (`security list-keychains`), when no listed keychain is set |

```json
{
  "mac": {
    "sign": {
      "allowedCredentials": ["CSC_LINK"]
    }
  }
}
```

- **A named identity** (`mac.sign.identity`, `pkg.identity` for the installer, or the `CSC_NAME` environment variable) is looked up in the listed keychain of `CSC_LINK` or `CSC_KEYCHAIN` that is set, else across the keychain search list when `keychainSearchList` is listed.
- **Without a named identity**, electron-builder signs with the first valid identity of the required type in that keychain, else across the keychain search list when `keychainSearchList` is listed.

`mac.sign.allowedCredentials` is required when the build signs with a keychain identity: a build that sets `CSC_LINK` (or `cscLink`), `CSC_KEYCHAIN` or a named identity, a `mas` or `mas-dev` build, and a build with `forceCodeSigning` fail with an `InvalidConfigurationError` without it, and a `CSC_LINK` or `CSC_KEYCHAIN` that is set but not listed fails the build too. These errors link to the [migration notes](../../migration/v27-build-changes.md#csc-identity-auto-discovery). Without the list and without any of these inputs, the app, the DMG and the `pkg` installer are built unsigned (a custom `mac.sign` signer is called without an identity), and the build warns once. `mas.sign` and `masDev.sign` replace the list of `mac.sign`, and a later configuration layer (an `extends` child, or the configuration passed to `build()` or with `-c`) replaces the list of an earlier one. A custom signer (a function or a module path in `mac.sign`) has no `sign` object for the list: list its sources in `mac.allowedCredentials` instead (with the same values and rules; setting both fails the build), and the identity found there is passed to the signer, while the `pkg` installer and the DMG look up theirs there too. Without that list, the custom signer is called without a keychain identity, also for a `mas` build or under `forceCodeSigning`. Ad hoc signing (`mac.sign.identity: "-"`) uses no identity source and needs no list. `CSC_IDENTITY_AUTO_DISCOVERY` is ignored, with a warning.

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
| Not set (default) | Uses the identity `CSC_NAME` names; without it, the first valid identity in the [identity sources](#identity-sources) `mac.sign.allowedCredentials` lists. Signing is skipped if none is found or none of the listed sources is set |
| `null` | Signing is skipped entirely |
| `"-"` | Ad-hoc signing — see caveats below |
| Certificate name | Uses that specific certificate from the listed [identity sources](#identity-sources) |

To skip signing, set `mac.sign.identity` to `null` in your config (CLI: `-c.mac.sign.identity=null`), or leave `mac.sign.allowedCredentials` and all `CSC_*` environment variables unset (the build then warns that nothing is signed).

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