#!/usr/bin/env bash
# Runs `electron-builder verify --mdm` on the installers directory and records its outcome. The log of verify has the result of
# each check; the recorded line has the exit code.
# env: CHECK, INSTALLERS, RESULTS, EB_VERSION, PROJECT_DIR, CONFIG, ALLOW_UNVERIFIED, RUNNER_TEMP, GITHUB_WORKSPACE
set -uo pipefail

record() {
  local message=${4//$'\t'/ }
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "${message//$'\n'/ }" >> "$RESULTS"
}

args=(verify "$INSTALLERS" --mdm --projectDir "$PROJECT_DIR")
if [ -n "$CONFIG" ]; then
  args+=(--config "$PROJECT_DIR/$CONFIG")
fi
if [ "$ALLOW_UNVERIFIED" = "true" ]; then
  args+=(--allow-unverified)
fi

if [ "$EB_VERSION" = "workspace" ]; then
  command=(node "$GITHUB_WORKSPACE/packages/electron-builder/cli.js")
  label="the electron-builder of the checked-out repository"
else
  command=(npx --yes "electron-builder@$EB_VERSION")
  label="electron-builder $EB_VERSION"
fi

# not in the project: npx would prefer an electron-builder the project has installed
cd "$RUNNER_TEMP" || exit 1
echo "${command[*]} ${args[*]}"
"${command[@]}" "${args[@]}"
code=$?
check="electron-builder verify --mdm on ${CHECK#verify-}"
if [ "$code" -eq 0 ]; then
  record verified "$check" "(all)" "$label: every check passed or was skipped"
else
  record failed "$check" "(all)" "$label exited with code $code: see the log of this step for the check that failed"
fi
