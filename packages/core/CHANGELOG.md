# @omega/core

## Unreleased

## 1.7.0 (2026-12-19)

### Fixed

- Bound provider-backed metacognition output to the internal-review allowance (4096 tokens with declared reasoning-effort support, otherwise 16384) at enforcing physical routes, including transparent routers and fallbacks, preserving smaller declared output maxima and tighter budgets while leaving ordinary main turns unchanged.
- Preserve shared failover circuit breakers and live route rebinding in review-only physical projections.
