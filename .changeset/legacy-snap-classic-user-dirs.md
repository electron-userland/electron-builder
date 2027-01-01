---
"app-builder-lib": patch
---

fix(snap): classic-confinement core18/core20/core22 snaps no longer replace the user's Documents, Desktop and other user directories with symlinks at launch. Before, the launcher exited without an error message when such a directory was not empty (as on Ubuntu 26.04), and replaced an empty one with a symlink to itself. Template builds now ship the same launcher scripts as builds without the template
