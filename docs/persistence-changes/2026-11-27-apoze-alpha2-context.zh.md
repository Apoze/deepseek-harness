---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-27-apoze-alpha2-context

[English](2026-11-27-apoze-alpha2-context.md) | 中文

## 概述

将两个 Apoze 事件的载荷与官方 alpha 版的消息来源类型及请求用途对齐。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-27-apoze-alpha2-context
baseline: false
changes:
  - root: "event:agent/generation-recovery"
    previous: "2026-11-05-native-022"
    after: "02476d1f25759cf2377e3b072a428d1dea81c196d4c531a9a15cd780b3edda07"
    decision: same-version
  - root: "event:compaction/request"
    previous: "2026-11-05-native-022"
    after: "362ec1f69370ccf93ba0cd071cf2d973d8ee78ac17752525e3a738f3b381a6c8"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

用户消息保留原有的 ID、角色、内容和来源必填字段，来源联合类型接受更多变体。系统提示的 sections、reset、complete 字段均为可选。旧的请求消息和恢复事件仍可按原值读取。

<a id="verification"></a>
## 验证

比较了新旧用户消息变体的规范定义，并在合并后的宿主上运行了会话、恢复和基本压缩测试。

<a id="dev-note"></a>
## 开发备注

无。
