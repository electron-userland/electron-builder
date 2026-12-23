---
"app-builder-lib": minor
---

feat(toolsets): accept a base64 SHA-512 checksum for custom toolsets and verify local `file://` archives

`toolsets.<name>.checksum` accepts the base64-encoded SHA-512 of the archive (88 characters, e.g. `openssl dgst -sha512 -binary <archive> | openssl base64 -A`) as well as the SHA-256 hex. electron-builder 26 used base64 SHA-512 for all toolset checksums, so a value from electron-builder 26 carries over unchanged. SHA-256 hex is the default because v27 downloads toolsets with the official `@electron/get` package, whose checksum verification (`sumchecker`) supports only SHA-256 hex; electron-builder verifies a SHA-512 download itself before it is cached or extracted, and deletes a corrupted download. A local `file://` archive is verified against its checksum before it is extracted; on a mismatch the build fails with a configuration error naming the file and both checksums, and the file is left in place. Prefixed values (`sha256:…`, `sha512-…`) and a hex-encoded SHA-512 are rejected before anything is downloaded or extracted. See https://www.electron.build/docs/toolsets#custom-toolset-checksum
