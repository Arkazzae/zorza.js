#!/bin/sh
# Installs Ubuntu packages on a GitHub-hosted runner (.github/workflows/contributions.yml).
#
#   tools/ci-apt-install.sh <package>[=<version>] ...
#
# The runner image adds third-party apt sources, and a plain `apt-get update` exits 100 when any of them fails
# (packages.microsoft.com answered 403 in 2 of 65 shader jobs on 2026-12-16) although every package here comes from
# Ubuntu's archive. So this updates Ubuntu's own sources only and retries that download, at most three times; apt
# still checks every file against the archive's signed Release file. A package it cannot install fails the step.
set -eu
if [ "$#" -eq 0 ]; then echo "usage: tools/ci-apt-install.sh <package>[=<version>] ..." >&2; exit 2; fi
pattern='(archive|security|ports)\.ubuntu\.com|apt-mirrors\.txt'
parts=$(mktemp -d)
trap 'rm -rf "$parts"' EXIT
for f in /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list; do
  if [ -f "$f" ] && grep -Eq "$pattern" "$f"; then cp "$f" "$parts/"; fi
done
list=/dev/null
if [ -f /etc/apt/sources.list ] && grep -Eq "^[^#]*($pattern)" /etc/apt/sources.list; then list=/etc/apt/sources.list; fi
if [ "$list" = /dev/null ] && [ -z "$(ls -A "$parts")" ]; then
  echo "ci-apt-install: no Ubuntu archive source under /etc/apt" >&2
  exit 1
fi
echo "ci-apt-install: Ubuntu sources: $list $(ls "$parts")"
attempt=1
until sudo apt-get update -o "Dir::Etc::SourceList=$list" -o "Dir::Etc::SourceParts=$parts" -o Acquire::Retries=3; do
  if [ "$attempt" -ge 3 ]; then
    echo "ci-apt-install: apt-get update of the Ubuntu sources failed $attempt times" >&2
    exit 1
  fi
  echo "ci-apt-install: apt-get update failed (attempt $attempt of 3), retrying in 15 s" >&2
  attempt=$((attempt + 1))
  sleep 15
done
sudo apt-get install -y --no-install-recommends -o "Dir::Etc::SourceList=$list" -o "Dir::Etc::SourceParts=$parts" \
  -o Acquire::Retries=3 "$@"
