---
"app-builder-lib": patch
---

fix: keep installed peerDependencies of production dependencies when collecting node_modules (#10642). Peers that are not installed, optional peers, and peers that are devDependencies of the app (including its workspace root or project dir) or ignored production dependencies (e.g. `electron`) are still left out.
