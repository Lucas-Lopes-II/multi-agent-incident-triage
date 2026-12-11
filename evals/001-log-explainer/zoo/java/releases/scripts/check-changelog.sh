#!/usr/bin/env bash
# Stops a release whose version has no section in CHANGELOG.md, so every
# published version says what changed.
set -euo pipefail

version=$(sed -n 's|^  <version>\(.*\)</version>$|\1|p' pom.xml)

if ! grep -q "^## \[$version\]" CHANGELOG.md; then
  echo "CHANGELOG.md has no section for version $version." >&2
  exit 1
fi
echo "CHANGELOG.md has a section for version $version."
