---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-20-apoze-rc4-context

English | [中文](2026-12-20-apoze-rc4-context.zh.md)

## Summary

Apoze recovery and compaction records accept the latest reminder and automatic Session resumption message sources.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

All previous message variants remain valid. The new source tags identify the origin of user input. Older readers retain the message content and treat an unfamiliar source as ordinary user input. Neither recovery nor compaction derives execution authority from this attribution.

<a id="verification"></a>
## Verification

The generation recovery and basic compaction suites passed, including retries, restoration from a JSON checkpoint and recording the summary request.

<a id="dev-note"></a>
## Dev Note

None.
