#!/bin/sh
# Fails when a request takes a line out of a file, so that a request removing an API is never merged without a person
# (HOW_TO_INTEGRATE.md of the GCP API allowlist plugin, Auto-merge). Copy to ci/ of the IaC repository, with the job
# of templates/ci/gitlab/ or templates/ci/github/. Needs git and the full history, no secret.
#
# Usage: refuse-api-removal.sh <base commit> <head commit of the request>
# Every line each changed file has where the request branched off must still be in it; a comma added to what was the
# last item of a list is not a change. A person lets a removal through with the label api-removal-approved.
set -eu
LC_ALL=C
export LC_ALL

base=$(git merge-base "$1" "$2")
head=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The lines of a file at a commit, sorted, without what the comma of a new next item changes; none when it is not there.
lines() {
  : >"$work/raw"
  if git cat-file -e "$1:$2" 2>/dev/null; then
    git show "$1:$2" >"$work/raw"
  fi
  sed -e 's/[[:space:]]*$//' -e 's/,$//' -e "s/\([\"']\),\([[:space:]]*#\)/\1\2/" -e "s/\([\"']\),\([[:space:]]*\/\/\)/\1\2/" \
    -e '/^$/d' "$work/raw" | sort
}

git -c core.quotePath=false diff --no-renames --name-only "$base" "$head" >"$work/files"
: >"$work/removed"
while IFS= read -r file; do
  lines "$base" "$file" >"$work/before"
  lines "$head" "$file" >"$work/after"
  comm -23 "$work/before" "$work/after" | while IFS= read -r line; do
    printf '%s: %s\n' "$file" "$line"
  done >>"$work/removed"
done <"$work/files"

[ -s "$work/removed" ] || exit 0
echo "This request takes lines out:"
cat "$work/removed"
case ",${REQUEST_LABELS:-${CI_MERGE_REQUEST_LABELS:-}}," in
*,api-removal-approved,*)
  echo "Let through: the request carries the label api-removal-approved."
  exit 0
  ;;
esac
echo "Refused. If a person read the change and the removal is wanted: add the label api-removal-approved and run again."
exit 1
