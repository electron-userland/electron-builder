---
"electron-publish": patch
---

fix: find an existing GitLab release that is not among the 20 most recent ones. Before, publishing to such a tag (for example a patch of an older version line) tried to create the release again and failed; now the upload goes to the existing release.
