# MDM Test Workflow

MDM tools such as Jamf and Intune install differently from a person double-clicking an installer: `installer -pkg <file> -target /` as root on macOS, and msiexec or the NSIS installer as SYSTEM on Windows, with no user session. electron-builder ships a reusable GitHub Actions workflow, `.github/workflows/mdm-test.yml`, that checks your installers that way before you hand them to your MDM admins.

:::note
Still taking shape: see [#10758](https://github.com/electron-userland/electron-builder/issues/10758). The e2e tier is experimental.
:::

It has two tiers:

- **Readiness**, on GitHub-hosted runners, with no credentials: [`electron-builder verify --mdm`](../cli.md#mdm-readiness---mdm) on your installers, and real installs of each one.
- **E2E (experimental)**, only when you pass your own self-hosted runner and Jamf Pro test instance: it uploads the pkg to your Jamf Pro, has the agent of your enrolled test Mac install it through your policy, and checks the result on that Mac.

The workflow changes nothing in your build: it checks what you built. The defaults of electron-builder stay as they are, and some of them fail these checks (see [What fails, and what to set](#what-fails-and-what-to-set)).

## Calling it

Upload the installers of your build as artifacts in the same workflow run, then call the workflow. Pin it to the commit of an electron-builder release tag (`electron-builder@<version>`), with the tag in a comment, and update it with your electron-builder version:

```yaml
jobs:
  build-mac:
    runs-on: macos-latest
    steps:
      # ... build and sign your app, e.g. `electron-builder --mac pkg`
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: installers-mac
          path: dist/*.pkg

  build-windows:
    runs-on: windows-latest
    steps:
      # ... build and sign your app, e.g. `electron-builder --win msi nsis`
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: installers-windows
          path: |
            dist/*.msi
            dist/*.exe

  mdm-test:
    needs: [build-mac, build-windows]
    permissions:
      contents: read
    uses: electron-userland/electron-builder/.github/workflows/mdm-test.yml@<commit of the tag> # electron-builder@<version>
    with:
      artifact-name: installers-*
      checks: verify-macos, verify-windows, install-pkg, install-msi, install-nsis
      electron-builder-version: <version>
```

The jobs run in your repository, with your runners and your run's artifacts. The `verify-*` jobs check out your repository (`contents: read`) to read your electron-builder configuration; the install jobs need no permissions.

### Inputs

| Input | Default | |
| --- | --- | --- |
| `artifact-name` | (required) | The artifact of the run with your installers at its root, or a glob pattern: the matching artifacts are merged. The `.pkg`, `.msi` and `.exe` files at the root are checked. |
| `checks` | (required) | The checks to run, separated by commas or spaces (see [Checks](#checks)). |
| `electron-builder-version` | | The electron-builder version, from npm, that runs `verify --mdm`: an exact version, e.g. the one your build uses. Required by the `verify-*` checks. |
| `project-dir` | `.` | `verify-*`: the directory of your project in your repository, with its electron-builder configuration. |
| `config` | | `verify-*`: a configuration file, relative to `project-dir`, when your build does not use the default one. |
| `allow-unverified` | `false` | `verify-*`: passes `--allow-unverified`. |
| `report-only` | `false` | Report failed checks in the job summary and in the outputs without failing the jobs, e.g. while you adopt the checks. |
| `linux-runner`, `macos-runner`, `windows-runner` | `ubuntu-latest`, `macos-latest`, `windows-latest` | Runner labels. The install jobs refuse a self-hosted runner: they install as root or SYSTEM, and only a GitHub-hosted runner is discarded after the job. |
| `e2e-runner`, `jamf-url`, `jamf-package-id`, `jamf-policy-trigger` | | The [E2E tier](#e2e-tier-experimental). |

The configuration is only read by `verify`: it runs `electron-builder verify --mdm` with `--projectDir`, without installing your project's dependencies, so a configuration file that `require`s them cannot be loaded. Use `config` to pass a JSON or YAML file then.

### Outputs

One output per check (`verify-linux`, `verify-macos`, `verify-windows`, `install-pkg`, `install-msi`, `install-nsis`, `e2e-jamf`), with one line per result: `<verified|failed>: <check>: <file>: <message>`. The job summary has the same results as a table.

For `verify-*`, each check of `verify --mdm` that passed or failed is a result of its own, e.g. `failed: verify --mdm on linux / MDM install scope: MyApp-1.0.0.pkg: verification failed: relocatable (…)`, and one more result has the exit code of `verify` (`verify --mdm on linux: (exit code)`). The checks that `verify` skipped, or could not run on the runner with `allow-unverified`, are in the log of the job only.

## Checks

| Check | Runs on | What it does |
| --- | --- | --- |
| `verify-linux`, `verify-macos`, `verify-windows` | Linux, macOS, Windows | `electron-builder verify <installers> --mdm`, with the checks that need the tools of that system (see [`verify --mdm`](../cli.md#mdm-readiness---mdm)): signature timestamps and notarization on macOS for a pkg, signature timestamps, install scope and UpgradeCode on Windows for an MSI, the pkg install scope anywhere. |
| `install-pkg` | macOS, GitHub-hosted | Installs each pkg with `sudo env -i PATH=… installer -pkg <file> -target /`: as root, with no `HOME` and no `USER`. **pkg installs as root**: `installer` succeeds. **pkg receipt and Info.plist**: each component package has a receipt with the version of the pkg; the app it lists is at the receipt's install location; its `CFBundleIdentifier` and `CFBundleShortVersionString` are the receipt's identifier and version; `CFBundleShortVersionString` and `CFBundleVersion` are one to three dot-separated integers. Then it removes the app and the receipt. |
| `install-msi` | Windows, GitHub-hosted | Installs each MSI with `msiexec /i <file> /q` as SYSTEM (a scheduled task with the SYSTEM principal), the command line Intune runs for a line-of-business MSI. **msi installs as SYSTEM**: msiexec exits 0 (or 3010). **msi per-machine**: Windows Installer reports the ProductCode installed for the machine, as a detection rule on the ProductCode needs. Then it uninstalls it with `msiexec /x <ProductCode> /q` as SYSTEM. |
| `install-nsis` | Windows, GitHub-hosted | Runs each `.exe` with `/S` as SYSTEM. **nsis installs as SYSTEM**: it exits 0. **nsis per-machine**: it registered an Uninstall entry in `HKEY_LOCAL_MACHINE` outside the profile of SYSTEM. Then it runs its uninstaller with `/S` as SYSTEM. |

Every `.exe` at the root of the artifact is run as an NSIS installer: upload the installers only, not the app executable or other tools.

The signature checks of `verify --mdm` fail for installers that are not signed and notarized. When you check unsigned builds, e.g. on pull requests, run `verify-linux` (which skips them) or `report-only`, and run `verify-macos` and `verify-windows` on your signed release builds.

## What fails, and what to set

| Result | Why | What to set |
| --- | --- | --- |
| `pkg installs as root` fails | A script of the pkg (`build/pkg-scripts`) needs a user session: `HOME`, `USER`, a signed-in user. | Make the scripts work as root with no user environment. |
| `pkg receipt and Info.plist` fails on a version | electron-builder copies the `package.json` version, so a prerelease such as `1.2.0-beta.1` reaches `CFBundleShortVersionString`. | [`mac.bundleShortVersion`](../mac.md) and `mac.bundleVersion` (or `buildVersion`) for such builds. |
| `verify` fails the pkg install scope | The pkg is relocatable, pkgbuild's default: Installer may update a stray copy of the app anywhere on the Mac instead of installing to `/Applications`. | [`pkg.isRelocatable: false`](../pkg.md#installation-behavior-options). |
| `msi per-machine` fails | The MSI target installs per user by default: run as SYSTEM, it installs into the profile of SYSTEM, where no user finds it. | [`msi.perMachine: true`](../msi.md#per-machine-vs-per-user-installation), or deploy it in user context. |
| `nsis per-machine` fails | The NSIS target installs per user by default, also into the profile of SYSTEM. | [`nsis.perMachine: true`](../nsis.md). |

## E2E tier (experimental)

With `e2e-runner`, the workflow also deploys the pkg through **your own** Jamf Pro test instance to **your own** enrolled test Mac. electron-builder holds no MDM credentials and no devices: this tier never runs in the electron-builder repository, and it needs everything below from you.

- A Jamf Pro sandbox or test instance, never a production one.
- A package record in it, whose file this tier replaces with your pkg (`POST /api/v1/packages/{id}/upload`), and a policy that installs that package with a custom event as its trigger, scoped to the test Mac only.
- An API client with Read Packages and Update Packages privileges.
- An enrolled test Mac registered as a self-hosted runner, whose runner user can run `/usr/local/bin/jamf`, `pkgutil` and `rm` with `sudo -n` (the tier removes the app and its receipt before and after the deployment). The job refuses a GitHub-hosted runner.
- One pkg in the artifact.

```yaml
  mdm-e2e:
    needs: build-mac
    uses: electron-userland/electron-builder/.github/workflows/mdm-test.yml@<commit of the tag> # electron-builder@<version>
    with:
      artifact-name: installers-mac
      checks: install-pkg
      e2e-runner: my-enrolled-test-mac
      jamf-url: https://jamf-sandbox.example.com
      jamf-package-id: '42'
      jamf-policy-trigger: mdm-test-install
    secrets:
      JAMF_CLIENT_ID: ${{ secrets.JAMF_SANDBOX_CLIENT_ID }}
      JAMF_CLIENT_SECRET: ${{ secrets.JAMF_SANDBOX_CLIENT_SECRET }}
```

Pass the two secrets explicitly, not with `secrets: inherit`. The workflow uses them for the upload only: they are written to files only the runner user can read for `curl`, never put on a command line, and the API token is revoked after the upload. The **pkg deploys through Jamf** check passes when `jamf policy -event <trigger>` succeeds, and the receipt check then shows whether it installed this pkg, with the receipt and the installed app as in `install-pkg`. Jamf Pro may take a while to make an uploaded file available to its distribution point; a stale file shows up as a receipt with another version.

Intune is not supported yet.

## In the electron-builder repository

`.github/workflows/mdm-readiness.yml` tests this workflow on itself, by hand and on pull requests that change it, its scripts (`.github/actions/mdm-test`), its fixture app (`test/fixtures/mdm-readiness`), the code it checks (`verify --mdm`, the pkg, MSI and NSIS targets) or the composites it uses. It builds the fixture app configured for MDM, whose checks must all pass, and the known-bad case of each check, whose check must fail with its own reason, and no other check:

| Check | Known-bad case |
| --- | --- |
| `verify-linux`: MDM install scope | a relocatable pkg (the default) |
| pkg installs as root | a postinstall that needs a user `HOME` |
| pkg receipt and Info.plist | a prerelease `CFBundleShortVersionString`, and separately a prerelease `CFBundleVersion` |
| msi installs as SYSTEM, nsis installs as SYSTEM | truncated installers |
| msi per-machine, nsis per-machine | the default, per-user MSI and NSIS installers |

`verify --mdm` runs on Linux only there: its signature timestamp and notarization checks need signed and notarized installers, and the electron-builder repository's CI holds no signing or notarization credentials, so they skip. Its macOS and Windows checks are covered by the tests of `verify --mdm`, and the guards of the workflow's scripts (input validation, runner checks, the receipt comparisons, the msiexec retry, the NSIS uninstall) by `test/src/mdmTestWorkflowTest.ts`, with the macOS and Windows tools stubbed.
