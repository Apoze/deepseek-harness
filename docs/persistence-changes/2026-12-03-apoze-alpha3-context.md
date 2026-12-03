---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-03-apoze-alpha3-context

English | [中文](2026-12-03-apoze-alpha3-context.zh.md)

## Summary

Apoze recovery and compaction accept the new message sources provided by alpha.3.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Previously recorded recovery contexts and compaction request messages retain their fields and source variants. The new todo reminder, plugin reference and instant messaging sources extend the accepted user messages.

<a id="verification"></a>
## Verification

Inspected the changed event types and ran the recovery and basic compaction tests.

<a id="dev-note"></a>
## Dev Note

None.
