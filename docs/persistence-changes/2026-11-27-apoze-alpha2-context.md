---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-27-apoze-alpha2-context

English | [中文](2026-11-27-apoze-alpha2-context.zh.md)

## Summary

Align the two Apoze event payloads with the official alpha's message source types and request purposes.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

The user-message variant still has the same required ID, role, content and source fields. Its source union accepts additional variants. The system-prompt sections, reset and complete fields are optional. Existing saved request messages and recovery events remain readable with their original values.

<a id="verification"></a>
## Verification

Compared the canonical definitions of the old and new user-message variants. Ran the session, recovery and basic compaction tests against the merged host.

<a id="dev-note"></a>
## Dev Note

None.
