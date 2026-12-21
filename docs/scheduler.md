# Scheduled maintenance

BullMQ registers a stable scheduler ID per job on one shared queue. Workers
compete for the same Redis job lock, not for separate timers per API replica.
BullMQ may recover a stalled delivery, so handlers must remain idempotent. All
participating processes must share the same Redis instance and queue prefix.
Schedules use UTC. Missed intervals are not replayed as an unbounded backlog.

- **00:00 UTC, session and token cleanup:** removes expired or revoked sessions
  and expired email verification and password reset tokens.
- **00:20 UTC, export retention:** invokes the existing expired export cleanup.
  Off by default. Set `ENABLE_SCHEDULED_EXPORT_RETENTION=true` consistently on
  participating processes only when they share the same persistent export
  storage mounted at the same path. An API with `ROLE=api` does not consume jobs.
- Redis is required. Set `ENABLE_SCHEDULER=false` everywhere to stop running
  this scheduler. Tests default to disabled.
- `GET /api/v1/admin/scheduler` requires an admin JWT. It returns per-job
  enablement and the most recent observed start time, duration and result, or
  `null` before a run. Results live in Redis and contain no record identifiers.

## Remaining domain handlers for #369

This does not implement the separate custody lifecycle (#255), approval
expiry (#281), escrow timeout and refund policy (#274), reconciliation,
notification and document retention, or snapshot verification features. Wire
those domain-owned handlers into the scheduler once available and approved.
The module does not schedule placeholder jobs or mutate escrow state to
pretend that a timeout policy is implemented.
