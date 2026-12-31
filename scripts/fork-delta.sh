#!/usr/bin/env bash
# Git for Windows sh is Bash; do not re-exec into a bash.exe from WindowsApps.
if [ -z "${BASH_VERSION:-}" ]; then
	exec bash "$0" "$@"
fi
set +o posix
set -eo pipefail
export LC_ALL=C GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1

fail() { printf 'fork:delta: %s\n' "$*" >&2; exit 1; }

case "${1-}" in
	'') if_merge=false ;;
	--if-merge) if_merge=true; shift ;;
	*) fail 'Usage: fork:delta [--if-merge]' ;;
esac
[[ $# == 0 ]] || fail 'Usage: fork:delta [--if-merge]'

if ! root=$(git rev-parse --show-toplevel 2>/dev/null); then
	$if_merge && exit 0
	fail 'Run in the fork worktree.'
fi
cd "$root"
merge_head=$(git rev-parse --git-path MERGE_HEAD)
source_matches() {
	local marker=' \(can1357/oh-my-pi@([0-9a-f]+)\)$'
	[[ $1 =~ $marker && ${BASH_REMATCH[1]} == "$2" ]]
}

pending=
confirmed=false
limit=8
if [[ -f $merge_head ]]; then
	merge_msg=$(git rev-parse --git-path MERGE_MSG)
	subject=
	if [[ -f $merge_msg ]]; then IFS= read -r subject < "$merge_msg" || :; fi
	subject=${subject%$'\r'}
	mapfile -t heads < "$merge_head"
	if [[ ${#heads[@]} != 1 || ! ${heads[0]} =~ ^[0-9a-f]+$ ]] ||
		! pending=$(git rev-parse -q --verify "${heads[0]}^{commit}") || [[ $pending != "${heads[0]}" ]]; then
		if $if_merge && [[ $subject != 'sync(upstream):'* ]]; then exit 0; fi
		fail 'Expected MERGE_HEAD to name exactly one full commit ID.'
	fi
	if [[ $subject == 'sync(upstream):'* ]]; then
		source_matches "$subject" "$pending" || fail 'MERGE_MSG upstream source does not match MERGE_HEAD.'
		confirmed=true
	elif [[ $pending == "$(git rev-parse -q --verify refs/heads/upstream)" ||
		$pending == "$(git rev-parse -q --verify refs/remotes/upstream/main)" ]]; then
		confirmed=true
	fi
	limit=7
elif $if_merge; then
	exit 0
fi

# Only the first-parent sync merges establish completed upstream baselines.
syncs=()
invalid_sync=
log=$(git log --first-parent --merges --basic-regexp --grep='^sync(upstream):' --no-notes --no-show-signature --format='%H%x09%P%x09%s' HEAD --)
while IFS=$'\t' read -r merge parents subject; do
	[[ $subject == 'sync(upstream):'* ]] || continue
	read -r first second extra <<< "$parents"
	if [[ -z $first || -z $second || -n $extra ]] || ! source_matches "$subject" "$second"; then
		invalid_sync=$merge
		break
	fi
	syncs+=("$second")
	[[ ${#syncs[@]} != "$limit" ]] || break
done <<< "$log"

if [[ -n $pending ]] && ! $confirmed; then
	# A raw-SHA merge can have only Git's default message and no updated upstream ref.
	# It must advance the recorded upstream side without sharing newer fork history.
	prior=${syncs[0]:-}
	if [[ -z $prior || $pending == "$prior" ]] ||
		! base=$(git merge-base --all HEAD "$pending") || [[ $base != "$prior" ]]; then
		$if_merge && exit 0
		fail 'Cannot identify this merge as upstream. Use sync(upstream): … (can1357/oh-my-pi@<full MERGE_HEAD>) as its subject.'
	fi
fi

[[ -z $invalid_sync ]] || fail "Sync merge $invalid_sync must have two parents and an upstream source matching its second parent."
[[ ${#syncs[@]} -gt 0 ]] || fail 'No completed first-parent upstream sync merge found.'
unmerged=$(git ls-files --unmerged)
[[ -z $unmerged ]] || fail 'Resolve and stage all merge conflicts before reporting.'

if [[ -n $pending ]]; then
	syncs=("$pending" "${syncs[@]}")
	comparison=(--cached "$pending")
	target='staged merge result'
else
	comparison=("${syncs[0]}" HEAD)
	target='committed HEAD'
fi
baseline=${syncs[0]}

diff=(git -c core.quotePath=true diff --no-color --no-renames --no-ext-diff --no-textconv --no-relative --ignore-submodules=dirty)
# Git's quoted paths keep tabs and newlines out of the field separators. Raw
# records classify paths; numstat counts lines without counting binary as text.
delta_data() {
	"${diff[@]}" --raw --numstat "${comparison[@]}" -- || return
	local i
	for ((i=1; i<${#syncs[@]}; i++)); do
		git merge-base --is-ancestor "${syncs[i]}" "${syncs[i-1]}" ||
			fail "Upstream sync baselines are not consecutive ancestors: ${syncs[i]} -> ${syncs[i-1]}."
		printf 'interval\n'
		"${diff[@]}" --raw "${syncs[i]}" "${syncs[i-1]}" -- || return
	done
}

report=$(delta_data | awk -F '\t' '
	$0 == "interval" { intervals++; next }
	/^:/ {
		path = $2
		if (intervals) {
			if (path in core) hits[path]++
			next
		}
		name = path
		sub(/^"/, "", name)
		group = (name ~ /(^|\/)vendor\//)
		status = substr($1, length($1))
		files[group]++
		if (status == "A") newPath[group]++
		else if (status == "D") deleted[group]++
		else {
			existing[group]++
			if (!group && name ~ /^(packages|crates)\/[^/]+\/src\//) {
				core[path] = 1
				order[++coreCount] = path
			}
		}
		next
	}
	NF == 3 && !intervals {
		name = $3
		sub(/^"/, "", name)
		group = (name ~ /(^|\/)vendor\//)
		added[group] += $1
		removed[group] += $2
	}
	function totals(label, f, a, r, m, n, d) {
		printf "%s: %d files, +%d -%d (net %+d); %d modified existing, %d new, %d deleted\n", label, f, a, r, a-r, m, n, d
	}
	END {
		totals("Total", files[0]+files[1], added[0]+added[1], removed[0]+removed[1], existing[0]+existing[1], newPath[0]+newPath[1], deleted[0]+deleted[1])
		for (g = 0; g <= 1; g++) totals(g ? "Vendor" : "Non-vendor", files[g], added[g], removed[g], existing[g], newPath[g], deleted[g])
		printf "Core hotspots (modified non-vendor source paths touched by upstream in at least 2 of %d sync intervals; not conflict counts):\n", intervals
		for (count = intervals; count >= 2; count--)
			for (i = 1; i <= coreCount; i++)
				if (hits[order[i]] == count) {
					printf "  %d/%d  %s\n", count, intervals, order[i]
					shown++
				}
		if (!shown) print "  None"
	}
')
printf 'Fork delta: %s vs upstream %s (line counts exclude binary files)\n%s\n' "$target" "$baseline" "$report"
printf '%s\n' 'Send generic fixes upstream first. Remove local patches only after upstream behavior matches and targeted acceptance checks pass.'

# Only upstream merges in a fork with a recorded prompt baseline need the staged comparison.
if [[ -n $pending ]] && git cat-file -e HEAD:prompt-baselines/source.json 2>/dev/null; then
	bun scripts/prompt-baseline.ts drift --merge "$pending"
fi
