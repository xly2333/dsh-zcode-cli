
- lib/provider/zcode.js (2026-11-19): reasoning streaming deltas now emit
  `reasoning-delta` instead of `text-delta` (contract per dsh-zcode-startplan
  stream-translator). Previously thinking streamed as body text and only
  collapsed into a thinking block at block-end.

- lib/zcode/app-server.js (2026-11-19): the protocol wire log is now OFF by
  default (ZCODE_WIRE_LOG=1 re-enables it with 8MB rotation). The ungated log
  reached 383MB of unbounded growth, contradicting the plugin-resident,
  clean-shutdown lifecycle goal.

- lib/zcode/app-server.js (2026-11-20): the process cache is keyed by
  conversationId, so with many concurrent sessions the LRU cap (4) evicted
  OTHER conversations' in-flight app-server processes mid-turn. close() on a
  busy process rejected its pending RPCs as "ZCode app-server session was
  torn down" and SIGKILLed the child, dying as "exited (code 1)" with empty
  stderr. Eviction is now busy-aware: busy processes are only unlinked from
  the cache (their own turn finally closes them), LRU victim selection skips
  busy processes (cache may temporarily exceed the cap), and armIdle re-arms
  instead of killing while busy.

- lib/provider/zcode.js (2026-11-20): when the CLI's failed terminal event
  carries no errorCode (upstream free-route throttle windows), the previous
  fallback discarded terminal.errorMessage as well, surfacing only the vague
  "turn failed without an error code" and hiding real causes such as
  "exceed quota limit". The terminal's errorMessage is now passed through.

- lib/zcode/app-server.js (2026-11-20, second pass): the eager on('exit')
  handler fired before the once('exit') handler and reported a bare
  "exited (code N)" with no stderr tail, shadowing the diagnostic detail the
  once-handler was written to provide. The eager handler now appends the
  captured stderr tail, matching the once-handler, so genuine child crashes
  surface their actual reason in the turn error message.

- lib/zcode/app-server.js (2026-11-20, third pass): the free upstream route
  rejects sends with "user concurrency limit exceeded" while other GLM
  sessions are in flight. DSH's outer retry policy gives only 2 attempts at
  1-2s intervals, so any turn started during another session's long turn
  failed outright (observed as a dead ZCode->DSH bridge turn). In-plugin
  wait-and-retry with its own counter now backs off 3s/8s/15s/25s/40s
  (~91s total) before re-sending on the same CLI session; the outer policy
  retries remain as the last-resort fallback.

- lib/zcode/app-server.js, lib/provider/zcode.js, lib/session/store.js,
  lib/zcode/process.js, lib/bootstrap-env.js, lib/index.js (cache & plugin
  disposal lifecycle + wire-log hardening + bootstrap discovery):
  1. Replace module-global app-server cache with instance-scoped `AppServerPool`
     and provider `dispose()` (`lifetime` AbortController + `oneShotRuns`
     tracking + `KILL_GRACE_MS = 3000` graceful process-tree teardown +
     abort-aware `sessions.acquire(conversationId, lifetime)`).
  2. Restrict opt-in `ZCODE_WIRE_LOG=1` to bounded inbound protocol metadata
     validated against `KNOWN_WIRE_METHODS`, preventing prompts or runtime
     credentials in outbound frames from ever touching disk.
  3. Decode Windows registry and candidate install roots across code pages to
     reliably discover non-ASCII ZCode installations and refresh stale
     desktop-managed runtime snapshots; covered by 24 unit tests in `tests/`.
