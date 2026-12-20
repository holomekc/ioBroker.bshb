#!/usr/bin/env bash
# Decides whether the commits since the last release warrant a new release and, if so,
# writes a "WORK IN PROGRESS" changelog section into README.md for release-script.
#
# Release-relevant (Conventional Commits):
#   feat: ...            -> minor
#   fix: ...             -> patch
#   chore(deps): ...     -> patch (runtime dependency update by Dependabot)
#   <type>!: ...         -> major
# Everything else (chore(deps-dev), ci, docs, test, ...) does not trigger a release.
#
# The commit subjects become the changelog and the (auto-translated) news shown to users
# in the ioBroker admin, so write feat/fix subjects for users, e.g.
# "fix: thermostats no longer lose their schedule after restart".
#
# Output: prints the bump (major/minor/patch) or nothing. Usage: auto-release.sh [forced-bump]
set -euo pipefail

last_tag=$(git describe --tags --abbrev=0 --match 'v[0-9]*')
subjects=$(git log "${last_tag}..HEAD" --no-merges --format=%s)

type_re='^([a-z]+)(\([^)]*\))?(!)?: (.+)$'
bump=""
entries=()
deps=false
rank() { case "$1" in major) echo 3 ;; minor) echo 2 ;; patch) echo 1 ;; *) echo 0 ;; esac; }
raise() { if [ "$(rank "$1")" -gt "$(rank "$bump")" ]; then bump=$1; fi; }

while IFS= read -r s; do
	[ -z "$s" ] && continue
	[[ $s =~ $type_re ]] || continue
	type=${BASH_REMATCH[1]} scope=${BASH_REMATCH[2]} breaking=${BASH_REMATCH[3]} text=${BASH_REMATCH[4]}
	case "$type$scope" in
		"chore(deps)" | "build(deps)" | "fix(deps)")
			raise patch
			deps=true
			;;
		feat* | fix*)
			if [ "$type" = feat ]; then raise minor; else raise patch; fi
			entries+=("${text^}")
			;;
	esac
	if [ -n "$breaking" ]; then raise major; fi
done <<<"$subjects"

if [ "$deps" = true ]; then entries+=("Dependencies updated"); fi
if [ -n "${1:-}" ] && [ "$1" != auto ]; then
	bump=$1
	if [ ${#entries[@]} -eq 0 ]; then entries+=("Maintenance release"); fi
fi
if [ -z "$bump" ]; then exit 0; fi

section="### **WORK IN PROGRESS**"$'\n\n'
for e in "${entries[@]}"; do section+="* (holomekc) $e"$'\n'; done
if grep -q '^### \*\*WORK IN PROGRESS\*\*' README.md; then
	echo "README.md already has a WORK IN PROGRESS section, keeping it" >&2
else
	SECTION="$section" python3 - <<'EOF'
import os, pathlib
p = pathlib.Path("README.md")
s = p.read_text(encoding="utf-8")
marker = "## Changelog\n"
assert marker in s, "README.md has no '## Changelog' heading"
s = s.replace(marker, marker + os.environ["SECTION"] + "\n", 1)
p.write_text(s, encoding="utf-8", newline="\n")
EOF
fi
echo "$bump"
