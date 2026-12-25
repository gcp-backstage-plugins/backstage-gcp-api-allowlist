#!/bin/sh
# A check of the requests of the GCP API allowlist plugin (its HOW_TO_INTEGRATE.md, Auto-merge). It fails when a file
# the request changes loses, changes or reorders a line it had where the request branched off, or gains a line that is
# not a list item. That is all it promises: it does not check which APIs are added, it never sees the merged result, the
# jobs run it on the plugin's branches only, and whoever may set the label below, or edit this script or its job in the
# request, passes it.
#
# Copy to ci/ of the IaC repository, with the job of templates/ci/gitlab/ or templates/ci/github/. Needs git and the
# full history, no secret. Usage: refuse-api-removal.sh <base commit> <head commit of the request>
#
# Not a change: a comma added after what was the last item, trailing spaces, blank lines. A list item is a line holding
# one quoted service name (in a .yaml or .yml file: `- name`). A person lets anything else through with the label
# api-removal-approved.
set -eu
LC_ALL=C
export LC_ALL

# The lines of a file at a commit, normalised, in $work/$3; reports what is not a plain text file.
lines() {
  : >"$work/raw"
  mode=$(git --literal-pathspecs ls-tree "$1" -- "$2" | cut -c1-6)
  case $mode in
  "") ;;
  100644 | 100755)
    git cat-file blob "$1:$2" >"$work/raw"
    if [ "$(tr -d '\000' <"$work/raw" | wc -c)" -ne "$(wc -c <"$work/raw")" ]; then
      printf '%s: not a text file\n' "$2" >>"$work/refused"
    fi
    ;;
  *) printf '%s: not a plain file (mode %s)\n' "$2" "$mode" >>"$work/refused" ;;
  esac
  sed -e 's/[[:space:]]*$//' -e 's/",$/"/' -e 's/",\([[:space:]]*#\)/"\1/' -e 's/",\([[:space:]]*\/\/\)/"\1/' \
    -e '/^$/d' "$work/raw" >"$work/$3"
}

# One changed file: every line it had is still there, in order; every other line is a list item.
compare() {
  lines "$base" "$1" before
  lines "$head" "$1" after
  case $1 in
  *.yaml | *.yml) yaml=1 ;;
  *) yaml=0 ;;
  esac
  FILE=$1 awk -v yaml="$yaml" '
    function indent(s) { match(s, /^[ \t]*/); return RLENGTH }
    function refuse(why, line) { print ENVIRON["FILE"] ": " why ": " line }
    function listed(i,   name, d, k) {
      name = "[a-z0-9-]+([.][a-z0-9-]+)+"
      if (!yaml) return h[i] ~ ("^[ \t]*\"" name "\"$")
      if (h[i] !~ ("^[ \t]*- (" name "|\"" name "\"|\047" name "\047)$")) return 0
      # An item at another depth than its neighbours can join one of them into the text of another.
      d = indent(h[i])
      if (i > 1 && h[i - 1] ~ /^[ \t]*- / && indent(h[i - 1]) != d) return 0
      # A comment ends a YAML scalar, so however deep it is, it is not what the item could run on into.
      for (k = i + 1; k <= m && h[k] ~ /^[ \t]*#/; k++) {}
      return k > m || indent(h[k]) <= d
    }
    FILENAME == ARGV[1] { b[++n] = $0; next }
    { h[++m] = $0 }
    END {
      next_line = 1
      for (j = 1; j <= n; j++) {
        for (k = next_line; k <= m && h[k] != b[j]; k++) {}
        if (k > m) { refuse("line taken out, changed or moved", b[j]); continue }
        for (i = next_line; i < k; i++) added[i] = 1
        next_line = k + 1
      }
      for (i = next_line; i <= m; i++) added[i] = 1
      for (i = 1; i <= m; i++) if ((i in added) && !listed(i)) refuse("added line that is not a list item", h[i])
    }
  ' "$work/before" "$work/after" >>"$work/refused"
}

if [ "${1:-}" = --file ]; then
  base=$2 head=$3 work=$4
  compare "$5"
  exit 0
fi

base=$(git merge-base "$1" "$2")
head=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
: >"$work/refused"

# -z: a file name may hold anything, a newline included.
git diff -z --no-renames --ignore-submodules=none --name-only "$base" "$head" >"$work/files"
if [ -s "$work/files" ]; then
  xargs -0 -n 1 sh "$0" --file "$base" "$head" "$work" <"$work/files"
fi

[ -s "$work/refused" ] || exit 0
echo "This request does more than add list items:"
cat "$work/refused"
case ",${REQUEST_LABELS:-${CI_MERGE_REQUEST_LABELS:-}}," in
*,api-removal-approved,*)
  echo "Let through: the request carries the label api-removal-approved."
  exit 0
  ;;
esac
echo "Refused. If a person read the change and it is wanted: add the label api-removal-approved and run again."
exit 1
