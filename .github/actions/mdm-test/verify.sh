#!/usr/bin/env bash
# Runs `electron-builder verify --mdm` on the installers directory and records the result of each of its checks, read from its
# log, plus one result for its exit code:
#   "<verified|failed>\tverify --mdm on <os> / <check of verify>\t<file name>\t<result or reason>"
#   "<verified|failed>\tverify --mdm on <os>\t(exit code)\t..."
# A check verify skipped, or reported as "cannot be verified" with --allow-unverified (a warning), is not recorded.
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
log=$(mktemp)
echo "${command[*]} ${args[*]}"
# no colors (GitHub Actions turns them on), so that the log lines can be read below
FORCE_COLOR=0 NO_COLOR=1 "${command[@]}" "${args[@]}" 2>&1 | tee "$log"
code=${PIPESTATUS[0]}

prefix="verify --mdm on ${CHECK#verify-}"
failed=0
# the result lines of verify: "  • verified  check=<check> file=<file> result=<message>", "  ⨯ verification failed  check=...
# reason=...", "  ⨯ cannot be verified  check=... reason=..." (a "•" warning with --allow-unverified), "  • skipped  check=..."
line_pattern='^ *(•|⨯) (verified|verification failed|cannot be verified) +check=(.*) file=(.*) (result|reason)=(.*)$'
while IFS= read -r line; do
  if ! [[ "$line" =~ $line_pattern ]]; then
    continue
  fi
  level=${BASH_REMATCH[1]} outcome=${BASH_REMATCH[2]} check=${BASH_REMATCH[3]} file=${BASH_REMATCH[4]} message=${BASH_REMATCH[6]}
  if [ "$outcome" = "verified" ]; then
    record verified "$prefix / $check" "${file##*[\\/]}" "$message"
  elif [ "$level" = "⨯" ]; then
    failed=$((failed + 1))
    record failed "$prefix / $check" "${file##*[\\/]}" "$outcome: $message"
  fi
done < "$log"
rm -f "$log"

if [ "$code" -eq 0 ]; then
  record verified "$prefix" "(exit code)" "$label exited with code 0: every check passed or was skipped"
elif [ "$failed" -gt 0 ]; then
  record failed "$prefix" "(exit code)" "$label exited with code $code"
else
  record failed "$prefix" "(exit code)" "$label exited with code $code and reported no failed check: see the log of this step"
fi
