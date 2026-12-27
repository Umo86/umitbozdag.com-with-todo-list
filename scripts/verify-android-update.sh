#!/usr/bin/env bash
# Refuse an APK that would require uninstalling the currently published app.
set -euo pipefail
apk="mobile/android/app/build/outputs/apk/release/app-release.apk"
tools_dir="$(find "${ANDROID_HOME:?}/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)"
cert() {
  local report digest
  report="$("$tools_dir/apksigner" verify --verbose --print-certs "$1")" || return 1
  # The signer prefix varies between Android SDK build-tools versions.
  digest="$(printf '%s\n' "$report" | awk '/certificate SHA-256 digest:/ && !/Source Stamp/ {print tolower($NF)}' | sort -u)"
  if ! [[ "$digest" =~ ^[0-9a-f]{64}$ ]]; then
    echo "::error::Expected one APK signer certificate" >&2
    printf '%s\n' "$report" | grep -Ei 'signer|certificate SHA-256' >&2 || true
    return 1
  fi
  printf '%s' "$digest"
}
version() { "$tools_dir/aapt" dump badging "$1" | sed -n "s/^package:.*versionCode='\([0-9]*\)'.*/\1/p"; }
package_id() { "$tools_dir/aapt" dump badging "$1" | sed -n "s/^package: name='\([^']*\)'.*/\1/p"; }
new_cert="$(cert "$apk")"
new_version="$(version "$apk")"
test "$new_version" = "$VERSION_CODE" || { echo "::error::Unexpected Android build number"; exit 1; }
test "$(package_id "$apk")" = "com.umitbozdag.backstage2"

# Pin the public certificate from the Windows-protected signing identity.
test "$new_cert" = "93e4d83c16ee649db6bb6ce4336cedc32f6c9347ff3a5d5d30131d43c3acea32" || { echo "::error::Unexpected signing identity (public certificate SHA-256: $new_cert)"; exit 1; }
# A successful release listing distinguishes first publication from an API failure.
tags="$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" --jq '.[].tag_name')"
if ! grep -qx 'android-v2-latest' <<< "$tags"; then
  if grep -q '^android-v2-build-' <<< "$tags"; then
    echo "::error::Missing stable release. Recover the previous verified APK first."
    exit 1
  fi
  echo "COMPATIBLE_FROM_BUILD=$new_version" >> "$GITHUB_ENV"
  echo "Verified first Backstage 2 package and signing certificate."
  exit 0
fi
release_data="$(gh api "repos/$GITHUB_REPOSITORY/releases/tags/android-v2-latest")"
old_asset="$(printf '%s' "$release_data" | jq -r '.assets[] | select(.name == "Backstage2.apk") | .id')"
test -n "$old_asset"
gh api -H 'Accept: application/octet-stream' "repos/$GITHUB_REPOSITORY/releases/assets/$old_asset" > "$RUNNER_TEMP/previous-backstage.apk"
old="$RUNNER_TEMP/previous-backstage.apk"
if [ "$(cert "$old")" != "$new_cert" ] || [ "$(package_id "$old")" != "$(package_id "$apk")" ]; then
  echo "::error::Signing certificate or app ID differs from the published APK. Release blocked to protect existing installations. Recover the original signing key; do not uninstall."
  exit 1
fi
if [ "$new_version" -le "$(version "$old")" ]; then
  echo "::error::The new version code must be higher than the published app."
  exit 1
fi
echo "Verified: same app, same signing certificate, newer version."
old_version="$(version "$old")"
chain_start="$(printf '%s' "$release_data" | jq -r '.body // ""' | sed -n 's/^Compatible updates from build \([0-9]*\).*$/\1/p' | head -1)"
chain_start="${chain_start:-$old_version}"
if ! [[ "$chain_start" =~ ^[0-9]+$ ]] || [ "$chain_start" -gt "$old_version" ] || [ "$chain_start" -le 0 ]; then
  echo "::error::Invalid compatibility metadata in the published release."
  exit 1
fi
echo "COMPATIBLE_FROM_BUILD=$chain_start" >> "$GITHUB_ENV"
