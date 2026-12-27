# Changelog

## 0.1.0

First release, as a community package. Moved from TanStack/ai#2566, with the contract fixes asked for there:

- A policy whose `network` capability is `deny` now blocks all egress, on create and on restore.
- `spawn().stdout` passes output through as written, instead of adding a newline to each read, which split lines that spanned two reads.
- `restoreSnapshot` no longer sends `size` or `region`, which the API refuses alongside a snapshot. It now passes the restore input's `env`.
- `spawn` honours `options.signal`: it refuses to start once aborted and stops the process on abort. `wait()` reports a missing exit status as 1, not 0.
- `wait()` and `follow()` have no client-side deadline, instead of the SDK's 10 minute and 1 hour defaults.
