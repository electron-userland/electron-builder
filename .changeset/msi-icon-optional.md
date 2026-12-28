---
"app-builder-lib": patch
---

fix(msi): only emit `Icon="…"` on shortcuts and ProgIds when the app has an icon

The MSI template declares `<Icon Id="…"/>` only when `iconPath` is set, but `MsiTarget` referenced that id unconditionally, so building an MSI for an app without an icon failed in `light.exe` with `LGHT0094: The identifier 'Icon:<Product>Icon.exe' could not be found`.
