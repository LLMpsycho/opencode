import type { Options } from "@anthropic-ai/claude-agent-sdk"
import { Effect } from "effect"
import type { PendingTools } from "../tools/pending.js"
import type { ClaudeSession } from "./session.js"

export interface Live {
  readonly session: ClaudeSession.Interface
  readonly pending: PendingTools.Interface
  model: string
  effort?: Options["effort"]
  // Settings that need a new process to change. Model and effort change on the running one.
  readonly launch: string
  waiting?: string[]
}

interface Owner {
  process?: Live
}

const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
export const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: toError })
export const attemptSync = <A>(run: () => A) => Effect.try({ try: run, catch: toError })

export const interrupt = Effect.fn("ClaudeProcess.interrupt")(function* (owner: Owner) {
  const process = owner.process
  if (!process) return
  yield* attempt(() => process.session.interrupt())
  process.pending.clear()
  process.waiting = undefined
}, Effect.uninterruptible)

export const stop = Effect.fn("ClaudeProcess.stop")(function* (owner: Owner) {
  const process = owner.process
  if (!process) return
  yield* attempt(() => process.session.stop()).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        process.pending.clear()
        owner.process = undefined
      }),
    ),
  )
}, Effect.uninterruptible)

/** Ends a process that stopped answering. `interrupt` and `stop` wait for a reply that it may never send. */
export const kill = (owner: Owner) =>
  Effect.sync(() => {
    owner.process?.session.kill()
    owner.process?.pending.clear()
    owner.process = undefined
  })