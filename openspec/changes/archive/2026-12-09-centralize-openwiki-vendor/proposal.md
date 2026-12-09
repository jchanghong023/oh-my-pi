# Proposal

## Why

OpenWiki 的上游副本与 OMP 自己编写的调用分派、Git 接入等逻辑混放在 `packages/coding-agent/src/vendor/openwiki/`。仓库默认不审查 `vendor/`，这既分散了第三方代码，也让 OMP 自己维护的行为有可能被跳过。

## What Changes

- 将 OpenWiki 上游源码、复制的查看器资源、许可证和来源记录集中到仓库根目录的 `vendor/openwiki/`，保留现有固定上游提交。
- 将 OMP 自己维护的实现移出 `vendor/`，与现有宿主接入代码一起接受常规审查；必须修改上游文件的本地差异通过可审查的补丁管理。
- 更新构建和打包引用；源码运行、npm 包和独立版保留现有入口和行为，用户仍只安装 OMP。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。仅调整源码布局、审查归属和打包接入，不改变 `openwiki` 规格。

## Impact

涉及 `vendor/openwiki/`、`packages/coding-agent` 中的 OpenWiki 接入、查看器资源打包与第三方声明，以及相应的测试引用。不升级 OpenWiki、不改变权限策略、Wiki 文件格式或用户命令，也不移动其他第三方项目。
