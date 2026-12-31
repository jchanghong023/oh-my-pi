# Run with -n: first() stops consuming JSONL at the user boundary.
def first_turn:
  first(foreach inputs as $entry ({};
    if $entry.type == "session" then
      if $id == "" or $entry.id != $id then error("会话 ID 不匹配") end |
      .cwd = $entry.cwd
    elif ($entry.type == "message" and $entry.message.role == "user") or
         ($entry.type == "custom_message" and $entry.attribution == "user") then
      .boundary = input_line_number
    elif $entry.type == "message" then error("首条用户消息前已有对话，无法确认边界")
    elif $entry.type == "custom" and $entry.customType == "committed-head" then
      .head = $entry.data | .line = input_line_number
    elif $entry.type == "custom" and $entry.customType == "date-cwd-reminder" and $entry.data.placement == "prefix" then
      .reminder = $entry.data.reminder
    elif $entry.type == "custom_message" then
      .injections += [$entry.content]
    else . end;
    select(.boundary))) // error("未找到首条用户消息");

def normalized: gsub("\\\\"; "/") | sub("/$"; "");
def remove_project_files($root):
  gsub("(?ms)^<file path=\"(?<path>[^\"]+)\">\\n(?<body>.*?)^</file>$";
    (.path | normalized) as $path |
    ($path | sub("/(AGENTS.md|.omp/RULES.md)$"; "")) as $parent |
    if (($path | startswith($root + "/")) or (($root + "/") | startswith($parent + "/"))) and
       ($path | endswith("/AGENTS.md") or endswith("/.omp/RULES.md"))
    then "" else "<file path=\"\(.path)\">\n\(.body)</file>" end);

# Expand supplementary characters to two slots to match JavaScript's UTF-16 offsets.
def remove_ranges($ranges):
  if ($ranges | length) == 0 then .
  else
    [explode[] | if . > 65535 then ., null else . end] |
    reduce ($ranges | sort_by(.start) | reverse[]) as $r (.;
      .[:$r.start] + .[$r.end:]) |
    map(select(. != null)) | implode
  end;

# Before offsets were recorded the sticky project rule followed the user rule.
# Remove at most one whole-line occurrence, never a substring of another rule.
def legacy_prompt($root; $rule):
  gsub("\r"; "") |
  gsub("(?ms)^<repo-rules>\\n(?<files>.*?)^</repo-rules>$";
    "<repo-rules>\n\(.files | remove_project_files($root))</repo-rules>") |
  gsub("(?ms)^<generic-rules>\\n(?<body>.*?)^</generic-rules>$";
    ("\n" + .body) as $body |
    ("\n" + $rule + "\n") as $needle |
    (if $rule != "" then $body | rindex($needle) else null end) as $at |
    if $at == null then "<generic-rules>\n\(.body)</generic-rules>"
    else "<generic-rules>\($body[:$at])\n\($body[$at + ($needle | length):])</generic-rules>" end);

first_turn |
if (.cwd | type) != "string" or .cwd == "" then error("缺少会话文件头") end |
if .line == null then error("缺少首轮 committed-head") end |
(.cwd | normalized) as $root |
($rules | gsub("\r"; "") | trim) as $rule |
.head.projectRuleRanges as $ranges |
{
  sessionId: $id, snapshotLine: .line, firstUserLine: .boundary,
  systemPrompt: (if (.head.systemPrompt | type) == "array" then
    [.head.systemPrompt | to_entries[] | .key as $block | .value |
      if $ranges == null then legacy_prompt($root; $rule)
      else remove_ranges([$ranges[] | select(.block == $block)]) end]
    else null end),
  tools: .head.wire.tools, reminder, injections,
  gaps: [(select($ranges == null and (.head.systemPrompt | type) == "array") |
      "旧快照缺少项目规则位置，仅按可核实的路径和整行正文匹配；其余常驻规则来源未确认"),
    (select((.head.systemPrompt | type) != "array") | "缺少首轮系统提示"),
    (select(.head.wire.tools == null) | "缺少首轮工具定义")]
}
