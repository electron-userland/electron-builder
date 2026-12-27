---
"app-builder-lib": major
---

fix: with `nativeModules.buildDependenciesFromSource`, a target whose platform differs from the host's is rebuilt with prebuilt binaries for the target, with a warning: native modules cannot be cross-compiled from source. feat: after packing (per slice for macOS universal, before the merge), every `.node` addon in `app.asar`, `app.asar.unpacked` or `app` is identified from its ELF / Mach-O / PE header and compared with the target platform/arch; a mismatch fails the build with the file, detected and expected target. Other mismatched native files (`.so`, `.dylib`, `.dll`, `.exe`) only warn, and files declared for another platform (`package.json` `os`/`cpu`, `prebuilds/<platform>-<arch>/` paths) are skipped. New opt-out option `nativeModules.verifyNativeBinaries?: boolean | "warn" | null` (`"warn"` logs only, `false` skips).

See https://www.electron.build/docs/migration/v27-build-changes#native-binaries-are-verified-against-the-target
