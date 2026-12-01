---
"app-builder-lib": patch
---

fix: keep installed peerDependencies of production dependencies when collecting node_modules (#10642). Peers that are not installed, and peers that are the app's devDependencies or ignored production dependencies (e.g. `electron`), are still left out.
