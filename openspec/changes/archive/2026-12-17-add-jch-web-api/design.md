# Design

## Context

`tab.requests()` 支持按时间、类型等过滤；`tab.request(id)` 可查看响应预览。

## Goals / Non-Goals

技能提供判断原则，不绑定网站或业务模型，不承诺捕获接管前的流量、所有协议、未结束的流、WebSocket 帧或传输层原始报文。不新增全量抓包、分页器、摘要接口或站点脚本。

## Decisions

- 沿用 `bundled-jch.ts` 的内置资源注册和 `disable-model-invocation: true`。技能正文只说明目标、优先级、真实数据来源和授权边界，不注入日常提示词，不设固定探索步骤。用现有 `tab.requests()` 和 Eval 在本地筛选、关联、计算；页面内查询沿用当前登录环境，不导出凭据。

## Risks / Trade-offs

- 浏览器可能回收记录或省略上传文件内容 → 不承诺事后恢复；不为补齐数据重放请求。
- 网络数据可能含敏感业务信息 → 只处理用户授权范围内的必要数据，不导出凭据。
