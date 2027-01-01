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
    elif $entry.type == "custom" and $entry.customType == "first-turn-delivery" then
      .delivery = $entry.data | .deliveryLine = input_line_number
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

def prompt_from($blocks; $ranges; $root; $rule):
  if ($blocks | type) == "array" then
    [ $blocks | to_entries[] | .key as $block | .value |
      if ($ranges | type) == "array" then
        remove_ranges([$ranges[] | select(.block == $block)])
      else legacy_prompt($root; $rule) end ]
  else null end;

def remove_one($item):
  (index($item)) as $at | if $at == null then . else .[:$at] + .[$at + 1:] end;

def multiset_minus($left; $right):
  reduce $right[] as $item ($left; remove_one($item));

first_turn |
if (.cwd | type) != "string" or .cwd == "" then error("缺少会话文件头") end |
if .line == null and .deliveryLine == null then error("缺少首轮上下文记录") end |
(.cwd | normalized) as $root |
($rules | gsub("\r"; "") | trim) as $rule |
.head.projectRuleRanges as $ranges |
(.delivery.projectRuleRanges) as $deliveryRanges |
(.delivery) as $delivery |
(if $delivery != null and ($delivery.systemPrompt | type) == "array" then
  prompt_from($delivery.systemPrompt; $deliveryRanges; $root; $rule)
 else
  prompt_from(.head.systemPrompt; $ranges; $root; $rule)
 end) as $effectivePrompt |
(if $delivery != null and ($delivery | has("tools")) then $delivery.tools else .head.wire.tools end) as $effectiveTools |
{
  sessionId: $id,
  snapshotLine: .line,
  deliveryLine: .deliveryLine,
  firstUserLine: .boundary,
  systemPrompt: $effectivePrompt,
  tools: $effectiveTools,
  promptSource: (if $delivery != null and ($delivery.systemPrompt | type) == "array" then "delivery" elif (.head.systemPrompt | type) == "array" then "snapshot" else null end),
  toolsSource: (if $delivery != null and ($delivery | has("tools")) then "delivery" elif .head.wire.tools != null then "snapshot" else null end),
  snapshot: (if (.head.systemPrompt | type) == "array" or .head.wire != null then {
    line: .line,
    blockCount: (if (.head.systemPrompt | type) == "array" then (.head.systemPrompt | length) else null end),
    toolsAvailable: (.head.wire.tools != null)
  } else null end),
  delivery: (if $delivery != null then {
    line: .deliveryLine,
    recorded: true,
    blockCount: (if ($delivery.systemPrompt | type) == "array" then ($delivery.systemPrompt | length) else null end),
    toolsAvailable: ($delivery | has("tools")),
    projectRuleRangesComplete: (if ($deliveryRanges | type) == "array" then (if $delivery.projectRuleRangesComplete == null then true else $delivery.projectRuleRangesComplete end) else null end),
    warning: (if ($deliveryRanges | type) != "array" then "发送前记录缺少项目规则位置，按可核实的来源排除；其余项目规则来源未确认"
      elif $delivery.projectRuleRangesComplete == false then "发送前记录无法完整映射项目规则位置，部分项目规则可能未扣除"
      else null end)
  } else {
    line: null,
    recorded: false,
    blockCount: null,
    toolsAvailable: false,
    projectRuleRangesComplete: null,
    warning: "缺少发送前上下文记录，仅审查首轮快照，无法确认发送前追加或调整"
  } end),
  promptAdjustments: (if (.head.systemPrompt | type) == "array" and $delivery != null and ($delivery.systemPrompt | type) == "array" then {
    added: multiset_minus($delivery.systemPrompt; .head.systemPrompt),
    removed: multiset_minus(.head.systemPrompt; $delivery.systemPrompt)
  } else null end),
  reminder,
  injections,
  gaps: [
    (select($ranges == null and (.head.systemPrompt | type) == "array") |
      "旧快照缺少项目规则位置，仅按可核实的路径和整行正文匹配；其余常驻规则来源未确认"),
    (select($effectivePrompt == null) | "缺少首轮系统提示"),
    (select($effectiveTools == null) | "缺少首轮工具定义"),
    (select($delivery != null and ($delivery.systemPrompt | type) != "array") |
      "发送前记录缺少系统提示，无法确认发送前上下文"),
    (select($delivery != null and ($delivery | has("tools") | not)) |
      "发送前记录缺少工具定义，部分工具信息未确认"),
    (select($delivery != null and ($deliveryRanges | type) != "array") |
      "发送前记录缺少项目规则位置，按可核实的来源排除；其余项目规则来源未确认"),
    (select($delivery != null and $delivery.projectRuleRangesComplete == false) |
      "发送前记录无法完整映射项目规则位置，部分项目规则可能未扣除")
  ]
}
