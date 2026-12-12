# Spec Delta

## ADDED Requirements

### Requirement: 终端 `/termdraw` 保留同名插件优先

交互式文本终端 MUST 在当前会话没有启用并注册 `/termdraw` 的插件时提供内置命令。存在同名插件命令时，补全与执行 MUST 沿用原插件行为，不重复显示或调用内置命令。其他命令的优先级 MUST 保持不变。内置绘图命令 MUST NOT 出现在原生 GUI、SDK 或非交互命令列表中。

#### Scenario: 没有同名插件时使用内置绘图
- **WHEN** 交互式文本终端的当前会话没有可用的同名插件命令，用户补全或执行 `/termdraw`
- **THEN** 补全只提供一个内置 `/termdraw`，执行打开内置绘图界面。

#### Scenario: 已启用的同名插件继续生效
- **WHEN** 当前会话的已启用插件注册了 `/termdraw`，用户通过补全或直接提交调用
- **THEN** 只显示插件命令及其原有参数补全，执行由插件处理，不打开内置画布。

### Requirement: 内置 `/termdraw` 保留原版全屏绘图操作

内置 `/termdraw` MUST 保留 `@termdraw/pi` 0.4.1 的全屏绘图界面、鼠标操作和绘图快捷键。画布获得焦点后，绘图输入 MUST NOT 触发底层 OMP 操作；当前会话及后台任务 MUST 继续运行。

#### Scenario: 全屏绘图与缩放
- **WHEN** 用户打开内置画布，用快捷键切换绘图工具、拖动鼠标绘图并调整终端大小
- **THEN** 画布沿用原版工具和操作，按新的大小显示，已绘内容保留，随后绘图的鼠标坐标与画布对应。

### Requirement: 保存字符画至当前输入框

在原版绘图界面触发保存的 `Enter` 或 `Ctrl+S` MUST 关闭画布并把字符画以原版 Markdown `text` 围栏格式插入发起绘图的当前输入框。插入 MUST 保留原草稿、字符画的空格和换行，MUST NOT 自动提交或替换整份草稿。

#### Scenario: 将图插入已有草稿
- **WHEN** 用户在已有草稿中选中内置 `/termdraw`，画出多行字符图后按 `Enter` 或 `Ctrl+S` 保存
- **THEN** 返回原输入框，图只插入一次，围栏独立成行，原文字和附件保留；没有新增已发送的聊天消息。

#### Scenario: 保存空画布
- **WHEN** 用户在空画布上直接保存
- **THEN** 回填原版的 `text` 围栏块，空图内容为单个空格。

### Requirement: 取消绘图或加载失败后恢复输入框

内置 `/termdraw` MUST 支持原版的 `Ctrl+Q` 或 `Ctrl+C` 取消。取消或加载失败 MUST 返回 OMP、恢复原有焦点和鼠标行为，不改变草稿正文或附件，不插入字符画。绘图依赖 MUST NOT 在未调用内置绘图时初始化；加载失败 MUST 只影响本次绘图。

#### Scenario: 放弃已有笔画
- **WHEN** 用户在保有草稿的会话中打开内置画布、绘图后按 `Ctrl+Q` 或 `Ctrl+C`
- **THEN** OMP 返回原输入框，草稿不变，未插入字符画，当前会话未退出、运行中的任务未被取消。

#### Scenario: 绘图库不能加载
- **WHEN** OMP 正常启动，但用户打开内置 `/termdraw` 时绘图库加载失败
- **THEN** OMP 报告无法打开画布，用户仍能继续编辑或使用原有命令，草稿不变。

### Requirement: 独立发行版离线提供内置绘图

OMP 独立发行版 MUST 随包提供内置 `/termdraw` 的运行依赖。用户 MUST NOT 需要安装插件、外部 Bun 或在运行时下载绘图依赖。

#### Scenario: 用独立发行包离线绘图
- **WHEN** 在 Windows x64 或 CentOS 7 Linux x64 上，从未安装 Bun 和同名插件的环境以 `OMP_OFFLINE=1` 运行 OMP 独立发行版，且无法访问公网
- **THEN** 用户仍可打开 `/termdraw`、用鼠标绘图并保存回输入框，也能再次打开后取消并保留已有草稿。
