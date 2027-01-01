#!/usr/bin/env bash
# Installs each .pkg directly in the installers directory the way an MDM agent runs it, checks the receipt and the installed app,
# and removes the app and its receipt again.
#
# usage: install-pkg.sh install|jamf
#   install: `installer -pkg <file> -target /` as root, with nothing in the environment but PATH (no HOME, no USER: a launchd job
#            of an MDM agent has no user session). Each pkg is installed on a clean machine: what an earlier one installed is removed.
#   jamf:    the one pkg was uploaded to Jamf Pro (jamf-upload.sh); the agent of this enrolled machine runs the policy of
#            JAMF_POLICY_TRIGGER, which installs it.
# env: INSTALLERS, RESULTS, JAMF_POLICY_TRIGGER (jamf)
#
# Checks, each with its known-bad case in .github/workflows/mdm-readiness.yml:
# - "pkg installs as root": the install exits 0 (known-bad: a postinstall that needs the HOME of a signed-in user).
# - "pkg receipt and Info.plist": each component package has a receipt with the version of this pkg, the app bundle it lists is at
#   the install location of the receipt, its CFBundleIdentifier and CFBundleShortVersionString are the identifier and version of
#   the receipt (what MDM inventory and detection compare), and CFBundleShortVersionString and CFBundleVersion are one to three
#   dot-separated integers (known-bad: a prerelease version such as 1.2.0-beta.1, which electron-builder copies from package.json,
#   once in CFBundleShortVersionString and once in CFBundleVersion). electron-builder builds the component package with the appId
#   and CFBundleShortVersionString as its identifier and version, so the receipt comparisons fail only for a pkg built or changed
#   by other tools; test/src/mdmTestWorkflowTest.ts has their known-bad cases.
set -uo pipefail

mode=${1:?install or jamf}
INSTALL_CHECK="pkg installs as root"
if [ "$mode" = "jamf" ]; then
  INSTALL_CHECK="pkg deploys through Jamf"
fi
RECEIPT_CHECK="pkg receipt and Info.plist"
DOT_SEPARATED_INTEGERS='^[0-9]+(\.[0-9]+){0,2}$'

record() {
  local message=${4//$'\t'/ }
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "${message//$'\n'/ }" >> "$RESULTS"
}

# The identifier and version of each component package of a pkg, one "<identifier> <version>" line each: a product archive has
# one PackageInfo per component, a component package one at its root
components() {
  local work status=0
  work=$(mktemp -d)
  if pkgutil --expand "$1" "$work/expanded" > /dev/null; then
    while IFS= read -r -d '' info; do
      printf '%s %s\n' "$(xmllint --xpath 'string(/pkg-info/@identifier)' "$info")" "$(xmllint --xpath 'string(/pkg-info/@version)' "$info")"
    done < <(find "$work/expanded" -maxdepth 2 -name PackageInfo -type f -print0)
  else
    status=1
  fi
  rm -rf "$work"
  return $status
}

# The install root of a receipt: its volume and install-location
receipt_root() {
  local plist volume location
  plist=$(pkgutil --pkg-info-plist "$1") || return 1
  volume=$(plutil -extract volume raw -o - - <<< "$plist") || return 1
  location=$(plutil -extract install-location raw -o - - <<< "$plist" 2> /dev/null || true)
  volume=${volume%/}
  location=${location#/}
  if [ -z "$location" ]; then
    echo "${volume:-/}"
  else
    echo "$volume/$location"
  fi
}

# The app bundles a receipt lists at the top of its install location
receipt_apps() {
  pkgutil --only-dirs --files "$1" | grep -E '^[^/]+\.app$' || true
}

plist_value() {
  plutil -extract "$2" raw -o - "$1" 2> /dev/null
}

# Removes the apps of the receipts of the components and the receipts, so that the next pkg installs on a clean machine
remove_installed() {
  local id expected root app
  while read -r id expected; do
    [ -n "$id" ] || continue
    if pkgutil --pkg-info "$id" > /dev/null 2>&1; then
      root=$(receipt_root "$id") || root=""
      while IFS= read -r app; do
        if [ -n "$root" ] && [ -n "$app" ] && [ -d "$root/$app" ]; then
          sudo -n rm -rf -- "${root%/}/$app"
        fi
      done < <(receipt_apps "$id")
      sudo -n pkgutil --forget "$id" > /dev/null || true
    fi
  done <<< "$1"
}

check_receipts() {
  local name=$1 components=$2 id expected plist version root app info bundle_id short_version bundle_version problems=() apps=0
  while read -r id expected; do
    [ -n "$id" ] || continue
    if ! plist=$(pkgutil --pkg-info-plist "$id" 2> /dev/null); then
      problems+=("no receipt for $id")
      continue
    fi
    version=$(plutil -extract pkg-version raw -o - - <<< "$plist")
    if [ "$version" != "$expected" ]; then
      problems+=("the receipt of $id has version $version, not $expected of this pkg")
    fi
    root=$(receipt_root "$id")
    while IFS= read -r app; do
      [ -n "$app" ] || continue
      apps=$((apps + 1))
      info="${root%/}/$app/Contents/Info.plist"
      if [ ! -f "$info" ]; then
        problems+=("$app is not at the install location of the receipt ($root): was it relocated?")
        continue
      fi
      bundle_id=$(plist_value "$info" CFBundleIdentifier || true)
      short_version=$(plist_value "$info" CFBundleShortVersionString || true)
      bundle_version=$(plist_value "$info" CFBundleVersion || true)
      echo "$id $version: ${root%/}/$app: CFBundleIdentifier=$bundle_id CFBundleShortVersionString=$short_version CFBundleVersion=$bundle_version"
      if [ "$bundle_id" != "$id" ]; then
        problems+=("$app: CFBundleIdentifier \"$bundle_id\" is not the receipt identifier $id")
      fi
      if [ "$short_version" != "$version" ]; then
        problems+=("$app: CFBundleShortVersionString \"$short_version\" is not the receipt version $version")
      fi
      if ! [[ "$short_version" =~ $DOT_SEPARATED_INTEGERS ]]; then
        problems+=("$app: CFBundleShortVersionString \"$short_version\" is not one to three dot-separated integers, which MDM version detection expects (set mac.bundleShortVersion)")
      fi
      if ! [[ "$bundle_version" =~ $DOT_SEPARATED_INTEGERS ]]; then
        problems+=("$app: CFBundleVersion \"$bundle_version\" is not one to three dot-separated integers (set mac.bundleVersion or buildVersion)")
      fi
    done < <(receipt_apps "$id")
  done <<< "$components"
  if [ "$apps" -eq 0 ] && [ ${#problems[@]} -eq 0 ]; then
    problems+=("no receipt lists an app bundle")
  fi
  if [ ${#problems[@]} -eq 0 ]; then
    record verified "$RECEIPT_CHECK" "$name" "the receipt matches the installed app, and its versions are dot-separated integers"
  else
    local joined
    printf -v joined '%s; ' "${problems[@]}"
    record failed "$RECEIPT_CHECK" "$name" "${joined%; }"
  fi
}

shopt -s nullglob nocaseglob
pkgs=("$INSTALLERS"/*.pkg)
shopt -u nullglob nocaseglob
if [ ${#pkgs[@]} -eq 0 ]; then
  record failed "$INSTALL_CHECK" "(artifact)" "no .pkg directly in the downloaded artifact"
  exit 0
fi
if [ "$mode" = "jamf" ] && [ ${#pkgs[@]} -ne 1 ]; then
  record failed "$INSTALL_CHECK" "(artifact)" "the Jamf tier deploys exactly one .pkg, and the artifact has ${#pkgs[@]}"
  exit 0
fi
# in jamf mode, with a command the runner user is allowed to run: its sudoers entry can name only the commands this script uses
if [ "$mode" = "jamf" ]; then probe=(/usr/local/bin/jamf version); else probe=(true); fi
if ! sudo -n "${probe[@]}" > /dev/null; then
  echo "::error::Installing as root needs passwordless sudo on this runner"
  exit 1
fi

for pkg in "${pkgs[@]}"; do
  name=$(basename "$pkg")
  echo "::group::$name"
  if ! parts=$(components "$pkg") || [ -z "$parts" ]; then
    record failed "$INSTALL_CHECK" "$name" "pkgutil --expand cannot read its component packages"
    echo "::endgroup::"
    continue
  fi
  remove_installed "$parts"

  log=$(mktemp)
  if [ "$mode" = "jamf" ]; then
    sudo -n /usr/local/bin/jamf policy -event "$JAMF_POLICY_TRIGGER" -verbose > "$log" 2>&1
  else
    sudo -n env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin /usr/sbin/installer -verboseR -pkg "$pkg" -target / > "$log" 2>&1
  fi
  code=$?
  cat "$log"
  # jamf policy exits 0 also when no policy ran: the receipt check below shows whether this pkg was installed
  if [ "$mode" = "jamf" ] && [ "$code" -eq 0 ]; then
    record verified "$INSTALL_CHECK" "$name" "jamf policy -event $JAMF_POLICY_TRIGGER exited with code 0"
  elif [ "$mode" = "jamf" ]; then
    record failed "$INSTALL_CHECK" "$name" "jamf policy -event $JAMF_POLICY_TRIGGER exited with code $code: see the log of this step"
  elif [ "$code" -eq 0 ]; then
    record verified "$INSTALL_CHECK" "$name" "installer -pkg ... -target / as root, with no user environment"
  else
    # what the scripts of the pkg printed is in the install log, not in the output of installer
    tail -n 40 /var/log/install.log || true
    record failed "$INSTALL_CHECK" "$name" "installer -pkg ... -target / as root with no user environment exited with code $code: a script of the pkg may need a user session (HOME, USER), see the install log in this step"
  fi
  rm -f "$log"

  if [ "$code" -eq 0 ]; then
    check_receipts "$name" "$parts"
  fi
  remove_installed "$parts"
  echo "::endgroup::"
done
