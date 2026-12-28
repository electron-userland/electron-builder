#!/usr/bin/env bash
# Reports what the check recorded: in the job summary, in the `results` output ("<status>: <check>: <file>: <message>" lines), and
# fails the job when a check failed, unless REPORT_ONLY is true. A check that recorded nothing fails the job in any case.
# env: CHECK, RESULTS, REPORT_ONLY, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY
set -euo pipefail

# a workflow command ends its title at a comma or colon, and decodes %XX
escape_data() { local value=${1//%/%25}; value=${value//$'\r'/%0D}; printf '%s' "${value//$'\n'/%0A}"; }
escape_property() { local value; value=$(escape_data "$1"); value=${value//:/%3A}; printf '%s' "${value//,/%2C}"; }

lines=""
failed=0
count=0
{
  echo "### MDM readiness: $CHECK"
  echo
  echo "| Result | Check | File | Details |"
  echo "| --- | --- | --- | --- |"
} >> "$GITHUB_STEP_SUMMARY"
if [ -f "$RESULTS" ]; then
  while IFS=$'\t' read -r status check file message; do
    [ -n "$status" ] || continue
    status=${status%$'\r'}
    message=${message%$'\r'}
    count=$((count + 1))
    if [ "$status" != "verified" ]; then
      failed=$((failed + 1))
      echo "::error title=$(escape_property "$check")::$(escape_data "$file: $message")"
    fi
    lines+="$status: $check: $file: $message"$'\n'
    printf '| %s | %s | %s | %s |\n' "$status" "$check" "$file" "${message//|/\\|}" >> "$GITHUB_STEP_SUMMARY"
  done < "$RESULTS"
fi

delimiter="mdm_results_$RANDOM$RANDOM$RANDOM"
{
  echo "results<<$delimiter"
  printf '%s' "$lines"
  echo "$delimiter"
} >> "$GITHUB_OUTPUT"
printf '%s' "$lines"

if [ "$count" -eq 0 ]; then
  echo "::error::$CHECK recorded no result: see the log of the steps above"
  exit 1
fi
if [ "$failed" -gt 0 ] && [ "$REPORT_ONLY" != "true" ]; then
  echo "$failed of $count results failed"
  exit 1
fi
echo "$failed of $count results failed$([ "$failed" -gt 0 ] && echo ' (report-only)')"
