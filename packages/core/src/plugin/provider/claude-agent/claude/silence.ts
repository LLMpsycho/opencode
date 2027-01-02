export * as ClaudeSilence from "./silence.js"

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { AIError } from "@opencode/ai/effect"
import { Clock, Deferred, Effect } from "effect"
import { Provider } from "../../../../provider.js"

/** Milliseconds without model output before a step fails: until the first message, then between messages. */
export interface Limits {
  readonly headers?: number
  readonly chunk?: number
}

/**
 * Claude Code cannot apply these limits itself: it raises a stream limit below 5 minutes to 5 minutes, and it repeats
 * a request that timed out before it reports a failure.
 */
export function limits(settings: Readonly<Record<string, unknown>> | undefined): Limits {
  return {
    headers: Provider.timeout(settings?.headerTimeout) || undefined,
    chunk: Provider.timeout(settings?.chunkTimeout) || undefined,
  }
}

// Status messages, such as `api_retry`, arrive while the provider itself stays silent. `thinking_tokens` arrives while
// a model thinks without output.
const isAnswer = (message: SDKMessage) =>
  message.type === "stream_event" ||
  message.type === "assistant" ||
  (message.type === "system" && message.subtype === "thinking_tokens")

/** Watches one step. `elapsed` completes with the error once a limit passes, and never completes without limits. */
export const watch = Effect.fnUntraced(function* (limits: Limits = {}) {
  const clock = yield* Clock.Clock
  const answering = yield* Deferred.make<void>()
  let last = 0

  const elapsed = Effect.gen(function* () {
    const silent = yield* Deferred.await(answering).pipe(
      Effect.as(false),
      limits.headers === undefined
        ? (wait) => wait
        : Effect.timeoutOrElse({ duration: limits.headers, orElse: () => Effect.succeed(true) }),
    )
    if (silent && limits.headers !== undefined) return timeout("headers", limits.headers)
    if (limits.chunk === undefined) return yield* Effect.never
    while (true) {
      const remaining = last + limits.chunk - clock.currentTimeMillisUnsafe()
      if (remaining <= 0) return timeout("chunk", limits.chunk)
      yield* Effect.sleep(remaining)
    }
  })

  return {
    elapsed,
    observe(message: SDKMessage) {
      if (!isAnswer(message)) return
      last = clock.currentTimeMillisUnsafe()
      Deferred.doneUnsafe(answering, Effect.void)
    },
  }
})

const timeout = (scope: "headers" | "chunk", timeoutMs: number) =>
  new AIError({
    reason: new AIError.Timeout({
      message: `Claude ${scope === "headers" ? "did not start to answer" : "stopped answering"} for ${timeoutMs / 1000} seconds`,
      scope,
      timeoutMs,
      operation: scope === "headers" ? "request" : "read",
    }),
  })