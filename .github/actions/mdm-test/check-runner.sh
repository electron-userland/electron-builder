#!/usr/bin/env bash
# Fails a check that runs on the wrong kind of runner: the installs change the machine (they install as root or SYSTEM), so they
# run on GitHub-hosted runners only, which are discarded after the job; the e2e tier runs on the caller's own enrolled machine only.
# env: CHECK, RUNNER_OS, RUNNER_ENVIRONMENT
set -euo pipefail

case "$CHECK" in
  verify-linux) os=Linux environment=any ;;
  verify-macos) os=macOS environment=any ;;
  verify-windows) os=Windows environment=any ;;
  install-pkg) os=macOS environment=github-hosted ;;
  install-msi | install-nsis) os=Windows environment=github-hosted ;;
  e2e-jamf) os=macOS environment=self-hosted ;;
  *)
    echo "::error::Unknown check: $CHECK"
    exit 1
    ;;
esac

if [ "$RUNNER_OS" != "$os" ]; then
  echo "::error::$CHECK runs on a $os runner, and this one is $RUNNER_OS: check the runner label inputs"
  exit 1
fi
if [ "$environment" != any ] && [ "${RUNNER_ENVIRONMENT:-}" != "$environment" ]; then
  if [ "$environment" = github-hosted ]; then
    echo "::error::$CHECK installs as root or SYSTEM, so it runs on GitHub-hosted runners only, and this one is ${RUNNER_ENVIRONMENT:-unknown}"
  else
    echo "::error::$CHECK runs on your own enrolled test machine (a self-hosted runner) only, and this one is ${RUNNER_ENVIRONMENT:-unknown}"
  fi
  exit 1
fi
echo "$CHECK on a $RUNNER_OS runner (${RUNNER_ENVIRONMENT:-unknown})"
