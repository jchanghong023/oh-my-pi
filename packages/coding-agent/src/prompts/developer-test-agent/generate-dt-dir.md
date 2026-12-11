指定源码目录（支持 Java、C/C++、Go 和 Python），扫描目录下所有业务类/源文件，全量为每个类/函数生成单元测试，自动创建 DT 任务队列并串行调度 `developer-test-agent` 逐个执行，最终输出执行报告。

## 参数

命令输入：`{{ rawArguments | verbatim }}`

- `{dir}` - 源码目录路径（必填，支持绝对路径和相对路径），如：
  - Java 绝对路径：`D:\workspaceGree\codecov\CodeCovService\src\main\java\com\huawei\codecov\freeresolver\service\reportconfig`
  - Java 相对路径：`src/main/java/com/huawei/codecov/freeresolver/service/reportconfig`
  - C/C++ 绝对路径：`D:\project\zstd\lib\dictBuilder`
  - C/C++ 相对路径：`src/core/service`
  - Go 绝对路径：`D:\project\myapp\internal\service`
  - Go 相对路径：`internal/service`
  - Python 绝对路径：`D:\project\myapp\app\services`
  - Python 相对路径：`app/services`

## 调用方式

```
/generate-dt-dir D:\workspaceGree\codecov\CodeCovService\src\main\java\com\huawei\codecov\freeresolver\service\reportconfig
/generate-dt-dir src/core/service
/generate-dt-dir internal/service
/generate-dt-dir app/services
```

目录路径跟随命令直接传入；若命令未传入目录，则通过交互让用户手动输入。系统根据扫描到的文件扩展名自动检测目标语言并应用对应规则。

## 执行流程

### 1. 确定目录路径

将上述命令输入作为 `{dir}`，路径外围的配对引号不属于路径。未传入时 MUST 用 `ask` 获取目录；取消或未填写时终止：

```json
{"html":"<form><label>源码目录 <input type=\"text\" name=\"directory\" required></label></form>"}
```

确定后续步骤的执行参数：

|参数|值|
|---|---|
|目录路径|命令参数中的 `{dir}` 或用户交互输入|
|覆盖率模式|Python `module-level`；其他语言 `class-level`|

> 本命令为全量生成模式，不依赖 Git 变更，直接扫描指定目录下所有业务类。

### 2. 扫描目录文件

从 `{dir}` 用 `read` 逐层扫描业务源码，收集 `.java`、`.cpp`、`.c`、`.cc`、`.cxx`、`.h`、`.hpp`、`.hxx`、`.go`、`.py`。目录列表截断时按提示分页。

- 进入目录前 MUST 排除 `.git`、`.venv`、`venv`、`env`、`site-packages`、`dist-packages`、`__pycache__`、`node_modules`、`vendor`、`third_party` 和 `third-party`。使用 `pyvenv.cfg` 识别任意命名的虚拟环境；不读取其子目录或创建任务。
- 不跟随符号链接或 Windows junction 到扫描根以外；若指定的根就是环境或第三方目录，报告原因并停止。

**语言检测规则**：
- 若扫描到 `.java` 文件 → 目标语言为 Java
- 若扫描到 `.c`/`.cpp`/`.cc`/`.cxx`/`.h`/`.hpp`/`.hxx` 文件 → 目标语言为 C/C++
- 若扫描到 `.go` 文件 → 目标语言为 Go
- 若扫描到 `.py` 文件 → 目标语言为 Python
- 若同时存在多种语言文件，以数量多的语言为准，少数语言文件单独处理（即为少数语言文件创建独立任务，任务 prompt 中标注目标语言，按该语言的过滤和生成规则执行）

过滤规则：
- Java: 排除 `*Test.java` 和 `*Tests.java` 测试文件
- C/C++: 排除 `*_test.cpp`、`*_test.c`、`*_test.cc`、`*_test.cxx`、`*_unittest.cpp`、`*_unittest.c`、`*_unittest.cc`、`*_unittest.cxx`、`Test*.cpp`、`Test*.c`、`Test*.cc`、`Test*.cxx`、`Test*.h`、`Test*.hpp`、`Test*.hxx`、`*_mock.cpp`、`*_mock.c`、`*_mock.cc`、`*_mock.cxx`、`*_mock.h`、`*_mock.hpp`、`*_mock.hxx`、`*_stub.cpp`、`*_stub.c`、`*_stub.cc`、`*_stub.cxx` 等测试/Mock 文件
- Go: 排除 `*_test.go` 测试文件
- Python: 排除 `test_*.py`、`*_test.py`、`conftest.py` 等测试/夹具文件

**目录扫描概览输出**：

```
目录扫描结果（{dir}）：
- 目标语言: {Java | C/C++ | Go | Python}
- 找到: {N} 个源文件
  - FileA.java / FileA.cpp / FileA.go / FileA.py
  - FileB.java / FileB.cpp / FileB.go / FileB.py
  - FileC.java / FileC.cpp / FileC.go / FileC.py
```

若目录下无源码文件，输出以下提示并**终止执行**：

```
目录 {dir} 下未检测到源码文件。
请检查目录路径是否正确。
```

### 3. 过滤无业务逻辑类

在创建任务之前，对步骤 2 中的所有文件进行前置过滤，提前排除无需生成测试的类，减少无效任务创建。

根据检测到的目标语言选择对应过滤规则。

#### Java 过滤规则

{% block filterJava %}{% endblock %}
{% block filterRest %}{% endblock %}
**通用判断流程**：
1. 从文件路径提取类名，检查是否符合跳过规则的命名特征
2. 若符合命名特征，使用 `read` 读取文件内容进一步检查内容特征
3. 若确认无业务逻辑，将该文件从列表中移除，记入跳过列表

**过滤输出**：

```
前置过滤结果：
- 需生成测试: {N} 个文件
  - FileA.java / FileA.cpp / FileA.go / FileA.py (全量生成)
  - FileB.java / FileB.cpp / FileB.go / FileB.py (全量生成)
- 已跳过: {K} 个文件
  - Constants.java / constants.h / constants.go / constants.py - 常量类/定义文件，无业务逻辑
  - OrderDTO.java / OrderData.h / OrderData.go / OrderData.py - 数据传输对象/纯数据类，无业务逻辑

覆盖率模式（按文件）: Python module-level；其他 class-level。默认门槛: 80%
```

过滤后的文件列表作为步骤 4 创建任务的输入。跳过的文件仍需在步骤 6 执行报告中体现。

### 4. 创建任务队列

按文件顺序建立本地队列，保存每个文件的路径、语言及下方完整 prompt。为每个文件生成待办文本 `为 {filename} 全量生成单元测试`；使用 `todo` 的 `append`、本次运行的新 `phase` 和 `items` 创建队列，保留已有待办。如标题已存在，加本次运行后缀；列表为空时不创建待办。

```json
{"op":"append","phase":"目录 DT","items":["为 src/core/OrderService.cpp 全量生成单元测试"]}
```

实际调用时使用本次队列的 `phase` 和标题 `items`，并逐字保留标题以供后续 `todo` 操作使用。**prompt 中只传入当前文件的详情，不允许传入多个文件的详情信息。**

#### 任务 Prompt 模板

```
【目录测试生成】

目录: {dir}
业务类: {filename}
生成类型: 全量生成
目标语言: {language}
覆盖率模式: {mode}
覆盖率阈值: {threshold}%

目标：测试通过，覆盖率达到当前文件的门槛，且断言有效。

使用 developer-test-agent 完成上面的测试任务。
```

#### Prompt 变量说明

|变量|来源|说明|
|---|---|---|
|`{dir}`|命令参数|源码目录路径（绝对或相对）|
|`{filename}`|步骤2扫描结果|业务类/源文件的相对路径|
|`{ClassName}`|从 filename 推导|去掉路径和后缀的类名/文件名|
|`{language}`, `{mode}`, `{threshold}`|每个文件的语言；Python `module-level`，其他 `class-level`；默认门槛 80|按文件交给子代理|

### 5. 串行执行任务

{% block serialOpening %}{% endblock %}
先用 `todo` 的 `view` 检查待办；若其他任务正进行，NEVER 用 `start` 改动其状态，直接派发当前 DT 任务，结束后仍用实际标题标记 `done`。

对当前文件，将下例中的路径、待办文本和 `task` 内容替换为实际值，`task` 内容使用上面的完整 prompt，包含该文件的目标语言：

```json
{"op":"start","task":"为 src/core/OrderService.cpp 全量生成单元测试"}
```

```json
{"context":"按当前文件与用户约束串行执行目录单元测试任务，保持原有语言路由和覆盖率规则。","tasks":[{"agent":"developer-test-agent","task":"【目录测试生成】\n目录: src/core\n业务类: src/core/OrderService.cpp\n目标语言: C/C++\n生成类型: 全量生成\n覆盖率模式: class-level\n覆盖率阈值: 80%\n目标：测试设计场景完整，覆盖率达到80%，并且断言有效性检查无问题。","solutionSpace":"按指定文件和覆盖率规则生成单元测试"}]}
```

{% block fallbackDone %}{% endblock %}
{% block errorHandling %}{% endblock %}
### 6. 输出执行报告

所有任务执行完毕后，汇总输出执行报告：

```
==========================================
全量 DT 执行报告
==========================================

目录: {dir}
覆盖率模式和门槛: 按文件列出

扫描统计:
- 扫描文件: {Total}
- 前置过滤跳过: {K}
- 需生成测试: {N}

前置过滤跳过（无业务逻辑类）:
┌─────────────────────┬──────────────────────────┐
│ 文件                │ 跳过原因                  │
├─────────────────────┼──────────────────────────┤
│ Constants.java      │ 常量类，无业务逻辑        │
│ OrderDTO.java       │ 数据传输对象，无业务逻辑   │
│ constants.h         │ 常量/宏定义文件，无业务逻辑│
│ OrderData.h         │ 纯数据结构体，无业务逻辑  │
│ constants.go       │ 常量/变量定义文件，无业务逻辑│
│ OrderData.go       │ 纯数据结构体，无业务逻辑  │
│ constants.py       │ 常量/变量定义文件，无业务逻辑│
│ OrderData.py       │ 纯数据类，无业务逻辑      │
└─────────────────────┴──────────────────────────┘

{% block reportResults %}{% endblock %}
==========================================
```

---

## 流程对比表

|测试文件状态|覆盖率模式|流程|
|---|---|---|
|不存在测试|class-level|generate → fix → coverage → 循环补充 → assertion-review|
|存在测试|class-level|coverage（优先）→ 若达标跳过 → 若未达标 generate → fix → coverage → 循环 → assertion-review|

---

## 注意事项

1. 目录为空时必须提示用户，不得创建空任务队列
2. 每个任务的 prompt 仅包含当前文件信息，严禁跨文件混入
3. 串行执行中，单个任务失败不阻塞后续任务执行
4. 前置过滤跳过的文件（DTO/Config/Enum 等无业务逻辑类）不创建任务，但仍需在步骤6执行报告中体现
5. 所有 DT 工作必须通过 `task` 委托给 `developer-test-agent`，不得由主 Agent 直接操作
6. 覆盖率门槛默认 80%；未达标在对应语言的预算内补测
7. 任务由主 Agent 按创建顺序串行调度
8. 已存在测试文件时，优先使用内置 `improve-coverage` 分析覆盖率，若已达标则跳过测试生成
9. 本命令按文件全量生成，不收集变更范围
10. 仅使用 `todo` 跟踪任务，使用 `task` 逐个串行调度
