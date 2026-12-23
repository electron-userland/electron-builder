---
"app-builder-lib": patch
---

fix: extracting a downloaded `.zip` (Electron, custom `electronDist` archives, toolsets) checks every write and every symlink target by real path: an entry or symlink target whose real path is outside the extraction directory fails the extraction, and so does a file entry at a path that holds a symlink or directory, or a symlink entry at a path that holds a file, directory or symlink
