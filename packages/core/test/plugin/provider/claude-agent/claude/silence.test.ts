import { describe, expect } from "bun:test"
import { AI, ai, AIError } from "@opencode/ai/effect"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ClaudeSessions } from "@opencode/core/plugin/provider/claude-agent/claude/sessions"
import { ID, make } from "@opencode/core/plugin/provider/claude-agent/index"
import { ClaudeIntegration } from "@opencode/core/plugin/provider/claude-agent/integration"
import { RequestKind } from "@opencode/core/plugin/provider/claude-agent/language-model/request-kind"
import { ClaudeProvider } from "@opencode/core/plugin/provider/claude-agent/provider"
import { SessionRecord } from "@opencode/core/plugin/provider/claude-agent/sync/record"
import { Provider } from "@opencode/core/provider"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import { PluginTestLayer } from "../../../fixture"
import { advance } from "../../../../lib/clock"
import { it, testEffect } from "../../../../lib/effect"
import { eventually } from "../../../../lib/eventually"
import { FakeClaude } from "../lib/fake-claude"
import { FakeIO } from "../lib/fake-io"
import { TestSessions } from "../lib/sessions"
import { TestTools } from "../lib/tools"

const first = TestSessions.prompt("Remember the marker COPPER-OTTER. Reply only with that marker.")
const limits = { headerTimeout: 120_000, chunkTimeout: 60_000 }
const never = new Promise<void>(() => {})

const timeout = (error: { readonly cause?: unknown }) => {
  if (!(error.cause instanceof AIError)) throw new Error(`Expected an AIError, got ${String(error.cause)}`)
  if (error.cause.reason._tag !== "Timeout") throw new Error(`Expected a timeout, got ${error.cause.reason._tag}`)
  return { scope: error.cause.reason.scope, timeoutMs: error.cause.reason.timeoutMs }
}

describe("Claude silence limits", () => {
  it.effect("a provider that never answers fails at headerTimeout, without waiting for Claude Code to stop", () =>
    Effect.gen(function* () {
      const turn = FakeClaude.expectTurn({ hold: never })
      const claude = FakeClaude.make([FakeClaude.expectStartup(), turn])
      const test = yield* TestSessions.start(claude, undefined, limits)
      const reply = yield* TestSessions.reply(test.model, first).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Effect.promise(() => claude.started(turn))
      yield* TestClock.adjust(limits.headerTimeout - 1)
      expect(reply.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust(1)
      expect(timeout(yield* Fiber.join(reply))).toMatchObject({ scope: "headers", timeoutMs: limits.headerTimeout })
      yield* Effect.promise(() => claude.runs[0]!.closed)
      expect(claude.runs[0]!.received.some((message) => message.request?.subtype === "interrupt")).toBe(false)
    }),
  )

  it.effect("a reply that stops halfway fails at chunkTimeout, and the next request starts a new Claude session", () =>
    Effect.gen(function* () {
      const stalled = { ...FakeClaude.expectTurn(), beforeResult: never }
      const claude = FakeClaude.make([FakeClaude.expectStartup(), stalled])
      const test = yield* TestSessions.start(claude, undefined, limits)
      const reply = yield* TestSessions.reply(test.model, first).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* advance(() => reply.pollUnsafe() !== undefined)
      expect(timeout(yield* Fiber.join(reply))).toMatchObject({ scope: "chunk", timeoutMs: limits.chunkTimeout })
      expect((yield* SessionRecord.make(test.storage).get("session-a"))?.history).toBeUndefined()
    }),
  )

  it.effect("Claude Code's own retries do not count as an answer", () =>
    Effect.gen(function* () {
      const retry = { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500 }
      const turn = { ...FakeClaude.expectTurn(), replies: [retry] }
      const claude = FakeClaude.make([FakeClaude.expectStartup(), turn])
      const test = yield* TestSessions.start(claude, undefined, limits)
      const reply = yield* TestSessions.reply(test.model, first).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Effect.promise(() => claude.reached(turn))
      yield* TestClock.adjust(limits.headerTimeout)
      expect(timeout(yield* Fiber.join(reply)).scope).toBe("headers")
    }),
  )

  it.effect("time that OpenCode spends on a tool call is not silence", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make(FakeClaude.replay("tools"))
      const test = yield* TestSessions.start(claude, undefined, limits)
      const prompt = TestTools.prompt()
      const replies: string[] = []
      for (let i = 0; i < 3; i++) {
        yield* TestClock.adjust(limits.headerTimeout * 2)
        const parts = yield* TestTools.step(test.model, prompt)
        replies.push(TestSessions.text(parts))
        TestTools.append(prompt, parts, TestTools.output)
      }
      expect(replies.at(-1)).toBe("COPPER-OTTER")
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("without configured limits a silent provider is left to Claude Code", () =>
    Effect.gen(function* () {
      const answer = Promise.withResolvers<void>()
      const turn = FakeClaude.expectTurn({ hold: answer.promise })
      const claude = FakeClaude.make([FakeClaude.expectStartup(), turn, FakeClaude.expectInterrupt()])
      const test = yield* TestSessions.start(claude)
      const reply = yield* TestSessions.reply(test.model, first).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.promise(() => claude.started(turn))
      yield* TestClock.adjust("2 hours")
      answer.resolve()
      expect(TestSessions.text(yield* Fiber.join(reply))).toBe("COPPER-OTTER")
      yield* test.registry.close()
      claude.check()
    }),
  )
})

describe("Claude silence limits from provider settings", () => {
  testEffect(PluginTestLayer).live("reach a chat, although OpenCode keeps them out of the SDK options", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([FakeClaude.expectStartup(), FakeClaude.expectTurn({ hold: never })], {
        probes: true,
      })
      const registry = ClaudeSessions.registry()
      yield* Effect.addFinalizer(() => registry.close())
      const host = yield* PluginHost.make(yield* Plugin.Service, ID)
      yield* make(FakeIO.make({ claude }), registry).effect(host)
      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make(ClaudeProvider.ID),
        value: Credential.External.make({
          type: "external",
          methodID: Integration.MethodID.make(ClaudeIntegration.METHOD_ID),
        }),
      })
      const providers = yield* Provider.Service
      yield* providers.transform((editor) => {
        editor.update(ClaudeProvider.ID, (provider) => {
          provider.settings = { headerTimeout: 50 }
        })
      })
      const ref = Model.Ref.make({ providerID: ClaudeProvider.ID, id: Model.ID.make("haiku") })
      const models = yield* Model.Service
      yield* eventually(models.get(ref.providerID, ref.id), (model) => model !== undefined)
      const resolver = yield* ModelResolver.Service
      const resolved = yield* resolver.resolve(ref)
      if (!resolved) throw new Error("Expected the haiku model")
      const error = yield* ai
        .stream(
          ai.request({
            model: resolved.model,
            prompt: "Reply with a marker.",
            http: { headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" } },
          }),
          { retry: false },
        )
        .pipe(Stream.runDrain, Effect.provide(AI.layer), Effect.flip)
      expect(error.reason).toMatchObject({ _tag: "Timeout", scope: "headers", timeoutMs: 50 })
      // Plugins that switch models match on this type.
      expect(toSessionError(error).type).toBe("provider.transport")
    }).pipe(Effect.provide(ModelResolver.layer)),
  )
})
