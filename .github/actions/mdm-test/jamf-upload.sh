#!/usr/bin/env bash
# Experimental. Replaces the file of the Jamf Pro package record JAMF_PACKAGE_ID with the one .pkg of the installers directory
# (POST /api/v1/packages/{id}/upload), with an API client of the caller's test instance. The credentials come from the secrets
# the caller passes, nothing else: they never reach a command line (curl reads them from files only this user can read).
# env: INSTALLERS, JAMF_URL, JAMF_PACKAGE_ID, JAMF_CLIENT_ID, JAMF_CLIENT_SECRET, RUNNER_TEMP
set -euo pipefail

if [ -z "$JAMF_CLIENT_ID" ] || [ -z "$JAMF_CLIENT_SECRET" ]; then
  echo "::error::The Jamf tier needs the JAMF_CLIENT_ID and JAMF_CLIENT_SECRET secrets of your test instance"
  exit 1
fi

shopt -s nullglob nocaseglob
pkgs=("$INSTALLERS"/*.pkg)
shopt -u nullglob nocaseglob
if [ ${#pkgs[@]} -ne 1 ]; then
  echo "::error::The Jamf tier deploys exactly one .pkg, and the artifact has ${#pkgs[@]}"
  exit 1
fi
pkg=${pkgs[0]}
# curl -F reads ; and , in a file name as its own syntax
if ! [[ "$(basename "$pkg")" =~ ^[A-Za-z0-9._\ -]+$ ]]; then
  echo "::error::The file name of the pkg has characters other than letters, digits, spaces, dots, dashes and underscores"
  exit 1
fi

work=$(mktemp -d "$RUNNER_TEMP/jamf.XXXXXX")
trap 'rm -rf "$work"' EXIT
chmod 700 "$work"
printf '%s' "$JAMF_CLIENT_ID" > "$work/client_id"
printf '%s' "$JAMF_CLIENT_SECRET" > "$work/client_secret"

curl --silent --show-error --fail-with-body --proto '=https' --max-time 60 \
  --data-urlencode "grant_type=client_credentials" \
  --data-urlencode "client_id@$work/client_id" \
  --data-urlencode "client_secret@$work/client_secret" \
  --output "$work/token.json" \
  "$JAMF_URL/api/oauth/token"
token=$(plutil -extract access_token raw -o - "$work/token.json")
echo "::add-mask::$token"
printf 'Authorization: Bearer %s\n' "$token" > "$work/headers"

echo "Uploading $(basename "$pkg") to package $JAMF_PACKAGE_ID"
curl --silent --show-error --fail-with-body --proto '=https' --max-time 1800 \
  --header "@$work/headers" \
  --form "file=@\"$pkg\"" \
  "$JAMF_URL/api/v1/packages/$JAMF_PACKAGE_ID/upload"
echo

# the token is good for a few minutes; it is not needed after the upload
curl --silent --show-error --proto '=https' --max-time 60 --request POST --header "@$work/headers" --output /dev/null \
  "$JAMF_URL/api/v1/auth/invalidate-token" || true
