---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-03-apoze-alpha3-context

[English](2026-12-03-apoze-alpha3-context.md) | 中文

## 概述

Apoze 恢复与压缩事件支持 alpha.3 新增的消息来源。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-apoze-alpha3-context
baseline: false
changes:
  - root: "event:agent/generation-recovery"
    previous: "2026-11-27-apoze-alpha2-context"
    after: "7cc8c8303fe92309cf0501c7de8182def3432bf14ab4a8680c866e2434939807"
    decision: same-version
  - root: "event:compaction/request"
    previous: "2026-11-27-apoze-alpha2-context"
    after: "629a262d95869e29629718fe6027e319fa4163481f5d9b0125ba19bd409efb65"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧恢复上下文与压缩请求保留原字段及来源。用户消息新增待办提醒、插件引用与即时消息来源。

<a id="verification"></a>
## 验证

已检查事件类型变更并运行恢复与基础压缩测试。

<a id="dev-note"></a>
## 开发备注

无。
