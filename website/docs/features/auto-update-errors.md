---
title: "Auto-Update Error Codes"
---

# Auto-Update Error Codes

electron-updater reports a failed check, download or install with the `error` event; a failed `checkForUpdates()` or `downloadUpdate()` also rejects with the same error. Most errors have a `code`:

```js
autoUpdater.on("error", error => {
  if (error.code === "ERR_UPDATER_MAC_READ_ONLY_VOLUME") {
    // for example, ask the user to move the app to the Applications folder
  }
  console.error(error.code, error.message)
})
```

`error.message` has the details. No code needs a retry loop: the next update check starts again, and downloads a rejected file again. To get a log file, set a [logger](./auto-update.md#debugging).

## Errors without an updater code

| Code or message | Meaning | What to do |
| --- | --- | --- |
| `net::ERR_…`, `Request timed out` | The network or the server cannot be reached. | Check again later. |
| `HTTP_ERROR_<status>` | The server answered with an error; `error.statusCode` has the status. | `401`, `403`: check the credentials, also [after a redirect](./auto-update.md#cross-origin-host-changes). `404` for `releases.atom`: `owner` or `repo` is wrong, or the GitHub repository is [private](./auto-update.md#private-github-update-repo). |
| `ENOENT` … `app-update.yml` | The app was built without an update feed. Calling `setFeedURL` does not replace the file for downloads. | Configure [`publish`](../publish.md#app-update-yml-feed) and build an [auto-updatable target](./auto-update.md#auto-updatable-targets). |
| `ERR_CHECKSUM_MISMATCH` | The file does not have the checksum in `latest*.yml`. | Publish the `.yml` and the files of the same build. Don't change a file, for example by signing it, after the `.yml` was written. |
| `ERR_XML_MISSED_ELEMENT` | GitHub: the repository has no releases. | Publish a release. |

## Finding the release

`latest*.yml` stands for the [channel file](../tutorials/release-using-channels.md) that the app asks for.

| Code | Meaning | What to do |
| --- | --- | --- |
| `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND` | The release or the server has no `latest*.yml` for the platform, arch and channel. | Upload the file named in the message, see [Cannot find latest.yml](../troubleshooting.md#auto-update). |
| `ERR_UPDATER_LATEST_VERSION_NOT_FOUND` | Private GitHub, GitLab: the request for the latest release failed. Bitbucket, Keygen: the request for `latest*.yml` failed. | The message has the cause: a network error, a wrong token, no published release, or a missing `latest*.yml`. |
| `ERR_UPDATER_INVALID_RELEASE_FEED` | GitHub: the latest release cannot be read. | The message has the cause, such as a network error, or a `406` when all releases are pre-releases: publish a full release, or set `allowPrerelease`. |
| `ERR_UPDATER_NO_PUBLISHED_VERSIONS` | GitHub: no published release fits the app's channel. GitLab: there is no release. | Publish the draft, or check `allowPrerelease` and `channel`. |
| `ERR_UPDATER_ASSET_NOT_FOUND` | Private GitHub, GitLab: the release lacks a file that `latest*.yml` lists. | Upload it under the name in the `.yml`. |
| `ERR_UPDATER_INVALID_TAG` | GitHub: the tag of the release has a `.` or `..` path segment. | Rename the tag. |
| `ERR_UPDATER_INVALID_UPDATE_INFO` | `latest*.yml` is empty or no valid YAML, or its [aliases expand too far](../migration/v27-runtime-changes.md#update-manifest-yaml-aliases-are-limited). | Publish the file as electron-builder writes it. Check that the server does not answer with an HTML page. |
| `ERR_UPDATER_RESPONSE_TOO_LARGE` | `latest*.yml` is larger than 10 MiB. | Check what the URL serves, or raise [`maxUpdateInfoSize`](./auto-update.md#update-security-options). |
| `ERR_UPDATER_INVALID_VERSION` | The version of the app or of `latest*.yml` is not a semver version. | Use a version such as `1.2.3`. |
| `ERR_UPDATER_NO_FILES_PROVIDED` | `latest*.yml` lists no files. | Publish the file as electron-builder writes it. |
| `ERR_UPDATER_UPDATE_FILE_NOT_FOUND` | Windows, Linux: `latest*.yml` lists no file of the installed type, such as `.exe` or `.deb`. | Build that target too, see [update file types](../migration/v27-runtime-changes.md#update-file-type). |
| `ERR_UPDATER_ZIP_FILE_NOT_FOUND` | macOS: `latest-mac.yml` lists no `zip` for the Mac's arch. | Build the `zip` target next to `dmg`. |
| `ERR_UPDATER_NO_WEB_PACKAGE_FOR_ARCH` | `nsis-web`: no package for the app's arch or `ia32`. | Build and publish the target [for that arch](../migration/v27-runtime-changes.md#an-nsis-web-installer-started-as-an-update-needs-a-package-file). |
| `ERR_UPDATER_INVALID_FILE_NAME` | The file name in `latest*.yml` is not usable, or has the wrong extension. | Use a plain file name with the extension of the target. |

## App and feed settings

| Code | Meaning | What to do |
| --- | --- | --- |
| `ERR_UPDATER_CROSS_ORIGIN_HEADERS_NOT_CONFIGURED` | [`crossOriginHeaders`](./auto-update.md#crossoriginheaders) is not set. | Set it before the first check. |
| `ERR_UPDATER_INVALID_CROSS_ORIGIN_HEADERS` | `crossOriginHeaders` threw or did not return an array of strings. | Return the header names to keep, `[]` for none. |
| `ERR_UPDATER_INSECURE_FEED` | A request or redirect uses plain `http` to a host that is not loopback. | Serve the feed over [`https`](./auto-update.md#allowinsecurefeed). |
| `ERR_UPDATER_LOOPBACK_REDIRECT` | A remote server redirects to the user's own machine. | Point the feed at the [final URL](./auto-update.md#local-update-server). |
| `ERR_UPDATER_INVALID_CHANNEL` | `autoUpdater.channel` was set to an empty string or no string. | Set a channel name, or `null`. |
| `ERR_UPDATER_INVALID_MAX_UPDATE_INFO_SIZE` | `maxUpdateInfoSize` is neither a positive integer nor `0`. | Correct it in the app or in `publish`. |
| `ERR_UPDATER_INVALID_PROVIDER_CONFIGURATION` | The provider options are a string, or a `custom` provider has no `updateProvider`. | Pass an options object with `updateProvider` to `setFeedURL`. |
| `ERR_UPDATER_UNSUPPORTED_PROVIDER` | electron-updater does not know the `provider`. | Use `github`, `gitlab`, `bitbucket`, `keygen`, `s3`, `spaces`, `r2`, `generic` or `custom`, see [Publish](../publish.md). |
| `ERR_UPDATER_FEED_BASE_URL_NOT_DECLARED` | A custom provider's `feedBaseUrl` is not a `URL`. | [Return the feed URL](../migration/v27-developer-changes.md#custom-provider-feed-base-url). |
| `ERR_UPDATER_CROSS_ORIGIN_HEADER_POLICY_MISSING` | A custom provider was created without electron-updater's runtime options. | [Pass them on](../migration/v27-developer-changes.md#custom-provider-feed-base-url) to `super()`. |

## Verification

The update is rejected and not installed. Don't answer these by turning a check off: installed apps are protected by it.

| Code | Meaning | What to do |
| --- | --- | --- |
| `ERR_UPDATER_MANIFEST_NOT_SIGNED` | The app has an update key, but `latest*.yml` is not signed. | [Sign the manifest](./signed-update-manifests.md#re-signing-a-published-manifest). |
| `ERR_UPDATER_MANIFEST_SIGNATURE_INVALID` | No trusted key matches the signature, or the file was changed after signing. | Sign it again with a key that the installed app trusts, see [Key Rotation](./key-rotation.md). |
| `ERR_UPDATER_INVALID_UPDATE_MANIFEST_PUBLIC_KEY`, `ERR_UPDATER_UPDATE_CONFIG_UNREADABLE` | The key in the app or in `app-update.yml` is no Ed25519 public key, or `app-update.yml` cannot be read. | [Correct the key](../migration/v27-runtime-changes.md#unreadable-update-manifest-key) and ship a new installer: this app cannot update itself. |
| `ERR_UPDATER_INVALID_SIGNATURE` | Windows: the installer is not signed by the app's `publisherName`, or none is configured. | Check the certificate and [`publisherName`](./code-signing/code-signing-win.md#publisher-name-and-update-verification). |
| `ERR_UPDATER_NO_PUBLISHER_NAME` | Windows: `app-update.yml` is missing, so there is no publisher to compare. | Keep the file electron-builder writes, or correct `updateConfigPath`. |
| `ERR_UPDATER_SIGNATURE_UNVERIFIABLE` | Windows: PowerShell could not check the signature, for example because it is blocked. | Use a [verifier without PowerShell](../win.md#how-do-you-use-a-custom-verify-function-to-enable-nsis-signature-verification-alternatives-instead-of-powershell). |
| `ERR_UPDATER_INSTALLER_VERSION_MISMATCH` | Windows, unsigned manifest: the installer's version is not the one in `latest.yml`. | Publish [both from the same build](../migration/v27-runtime-changes.md#nsis-update-installers-must-carry-the-updates-version). |
| `ERR_UPDATER_INVALID_UPDATE_FILE` | Your [`verifyUpdateFile`](./auto-update.md#custom-downloaded-file-verification) rejected the file, or it is not an AppImage for this arch. | See the reason in the message. |
| `ERR_UPDATER_NO_CHECKSUM` | `latest*.yml` has no checksum for the file. | Publish the file as electron-builder writes it. |
| `ERR_UPDATER_DOWNLOAD_SIZE_EXCEEDED` | The server sent more bytes than the `size` in `latest*.yml`. | As for `ERR_CHECKSUM_MISMATCH`. |
| `ERR_UPDATER_UPDATE_FILE_CHANGED` | The downloaded file changed before the install. It is removed. | Nothing for a single case. Otherwise look for software that changes files in the cache. |
| `ERR_UPDATER_WEB_INSTALLER_DISABLED` | The update is an `nsis-web` installer, which the app does not accept. | Publish the `nsis` installer, or see [`disableWebInstaller`](./auto-update.md#disablewebinstaller). |

## Installing

| Code | Meaning | What to do |
| --- | --- | --- |
| `ERR_UPDATER_INSTALLER_ELEVATION_REFUSED` | Windows: the installer needs administrator rights, but the app is in a folder that the user can change. | Install [per machine](../migration/v27-runtime-changes.md#nsis-update-installer-start-and-elevate-exe) in Program Files, or keep a per-user app per user. |
| `ERR_UPDATER_INSTALLER_START_FAILED` | Windows: the downloaded installer is gone, for example quarantined by antivirus. | See [false positives](../troubleshooting.md#windows-specific). |
| `ERR_UPDATER_MAC_READ_ONLY_VOLUME` | macOS: the app runs from a disk image or the Downloads folder. | Ask the user to [move it to Applications](./auto-update.md#macos-install-access). |
| `ERR_UPDATER_MAC_INSTALL_NEEDS_ADMINISTRATOR` | macOS: the user cannot replace the app, and `allowAdministratorPrompt` is `false`. | Update it with [the tool that installed it](./auto-update.md#macos-install-access). |
| `ERR_UPDATER_MAC_PROXY_SERVER_FAILED` | macOS: the local server that hands the file to Squirrel.Mac failed. | Check whether other software blocks connections to `127.0.0.1`. |
| `ERR_UPDATER_ELEVATION_COMMAND_NOT_FOUND` | Linux: `pkexec` or `sudo`, the package manager or `sha512sum` is not in the system directories. | [Install it](./auto-update.md#linux-elevation-missing) from the distribution. |
| `ERR_UPDATER_OLD_FILE_NOT_FOUND` | Linux: `APPIMAGE` is not set or not an absolute path. | Start the app from its AppImage. |

## Harmless: differential download

These appear only in the log, mostly after `Cannot download differentially, fallback to full download`. The update is then downloaded in full.

| Code | Meaning |
| --- | --- |
| `ERR_UPDATER_BLOCKMAP_FILE_NOT_FOUND`, `ERR_UPDATER_RELEASE_NOT_FOUND` | GitLab: the release of the old or the new version, or its `.blockmap` file, is missing. |
| `ERR_UPDATER_BLOCKMAP_FORMAT_CHANGED` | The old and the new `.blockmap` have [formats that cannot be compared](./auto-update.md#blockmap-compatibility). The next update is differential again. |
| `ERR_UPDATER_INVALID_BLOCKMAP` | The `.blockmap` is damaged or belongs to another file. |
| `ERR_UPDATER_RANGE_NOT_SUPPORTED` | The server does not support range requests. |
| `ERR_UPDATER_MULTIPLE_RANGES_NOT_SUPPORTED` | The server does not support several ranges in one request. electron-updater first retries with one range per request. |
| `ERR_UPDATER_MULTIPART_HEADER_TOO_LARGE`, `ERR_DATA_SPLITTER_…` | The server's answer to a range request is malformed. |
