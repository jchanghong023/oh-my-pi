# Run in the calling OMP Bash session; never fall back to another transcript.
(
  if [[ -z ${PI_SESSION_ID:-} || ! -f ${PI_SESSION_FILE:-} || ! -r $PI_SESSION_FILE ]]; then
    echo '当前会话 ID 或会话文件不可用' >&2
    exit 1
  fi
  # Older snapshots lack ranges. Resolve their comparison file from the recorded cwd, not the shell cwd.
  dir=$(jq -ner --arg id "$PI_SESSION_ID" '
    first(inputs | select(.type != "title")) |
    if .type == "session" and .id == $id then .cwd else error("会话文件头或 ID 不匹配") end
  ' "$PI_SESSION_FILE") || exit 1
  dir=${dir//\\//}
  rules=(--arg rules '')
  while [[ -n $dir && $dir != "${HOME//\\//}" && $dir == */* ]]; do
    if [[ -d $dir/.omp ]]; then
      if [[ -r $dir/.omp/RULES.md ]]; then rules=(--rawfile rules "$dir/.omp/RULES.md"); fi
      break
    fi
    [[ ! -e $dir/.git ]] || break
    dir=${dir%/*}
  done
  jq -ne --arg id "$PI_SESSION_ID" "${rules[@]}" -f "$(dirname "${BASH_SOURCE[0]}")/first-turn.jq" "$PI_SESSION_FILE"
)
