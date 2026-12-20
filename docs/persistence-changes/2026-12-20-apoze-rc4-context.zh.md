---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-20-apoze-rc4-context

[English](2026-12-20-apoze-rc4-context.md) | 中文

## 概述

Apoze 的恢复和压缩记录支持最新提醒和自动恢复会话这两种消息来源。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-20-apoze-rc4-context
baseline: false
changes:
  - root: "event:agent/generation-recovery"
    previous: "2026-12-03-apoze-alpha3-context"
    after: "20adfce3a8a60797e5be760c113ba0a598b571a0f6e61ebf54ad61d876566aa4"
    decision: same-version
  - root: "event:compaction/request"
    previous: "2026-12-03-apoze-alpha3-context"
    after: "f3d941c04198bbc74d96fb2065cfef50046200ae4f6009b1a53b5870609045b8"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

所有旧消息变体仍然有效。新增的来源标签标明用户输入的来历。旧版读取器保留消息内容，并将未知来源视为普通用户输入。恢复和压缩都不会根据此标签授予执行权限。

<a id="verification"></a>
## 验证

生成恢复和基本压缩测试均已通过，覆盖重试、从 JSON 检查点恢复以及记录摘要请求。

<a id="dev-note"></a>
## 开发备注

无。
