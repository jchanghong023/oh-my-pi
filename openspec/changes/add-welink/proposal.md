## Why

内网用户希望通过 GreenTrans 把 WeLink 中的指令和资料交给正在运行的 OMP。多个批次共用固定文件名时，后续上传可能覆盖尚未领取的任务。

## What Changes

- 增加公司内网交互模式专用的 `--welink`，每三秒用 MLSD 列出根目录，按记录号顺序串行领取 `omp_welink_{timestampMs}_{firstRecordId}_{lastRecordId}.zip`。复用已登录的 FTPS 控制连接，断线或请求失败时在下一轮自动重试。
- 本地持久排队、去重，自动向 main 会话投递文本、图片和 PDF，显示状态与收件提示。

## Capabilities

### New Capabilities

- `welink`：内网中转收件和主会话投递。

### Modified Capabilities

无。

## Impact

影响 coding-agent 启动参数、交互生命周期和本地数据目录。启用后拥有中转账号写入权限的人可给 AI 下达任务，仅适用于可信内网。
