# Tasks

## 1. 源码归位与宿主接入

- [x] 1.1 将 OpenWiki 上游文件、查看器资源和许可证集中到 `vendor/openwiki/`。按原固定提交核对引入清单及复制内容；将必要的上游文件差异记录为 `patches/` 中可审查的补丁，核对补丁与实际副本一致。
- [x] 1.2 将 OMP 的结构化调用分派、Git 适配和其他本地实现移出 `vendor/`，迁移受影响的调用方及测试引用。运行 `openwiki-core.test.ts` 和 `openwiki-skill-bridge.test.ts`，验证当前项目限制、只读查询、审批和计划模式行为保持不变。

## 2. 资源与发行接入

- [x] 2.1 更新源码、npm 打包和独立版构建的入口及资源路径，完成切换后删除旧包内副本。运行 `openwiki-visualize-args.test.ts` 和 `openwiki-visualizer-assets.test.ts`，确认参数处理、查看器资源和静态导出仍可用，保留构建时资源完整性校验。
- [x] 2.2 同步第三方声明和许可证收集路径，通过 `cli-license.test.ts` 验证 OpenWiki 和查看器资源的许可证仍可查阅；运行项目要求的格式化和静态检查。

## 3. 发行产物验收

- [x] 3.1 从源码工作树和在仓库外安装的实际 npm 产物分别查询同一份已有 Wiki，并在断公网时启动查看器和进行静态导出。确认查看页面及导出能加载本地资源，且 npm 产物不依赖源码工作树。
- [x] 3.2 在 Windows、Linux 从仓库外运行实际独立版，复用已有 Wiki 验证查询、查看和静态导出；确认没有另装 OpenWiki、Node.js 或外部 Git 的要求，不访问公网资源，也不依赖工作树或其 `node_modules`。
