---
---

ci: add a reusable MDM test workflow (`.github/workflows/mdm-test.yml`, `on: workflow_call`) that runs `electron-builder verify --mdm` on the installers of a build and installs them the way an MDM does (pkg as root, MSI and NSIS as SYSTEM) on GitHub-hosted runners, with an experimental Jamf Pro e2e tier for a caller's own test instance and enrolled Mac. No package changes.
