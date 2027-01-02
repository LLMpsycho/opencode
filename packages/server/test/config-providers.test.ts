import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Config } from "@opencode/schema/config"
import { Effect, Schema } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

const start = Effect.fnUntraced(function* (text: string) {
  const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-config-provider-")))
  const file = path.join(tmp.path, "global", "opencode.jsonc")
  yield* Effect.promise(() => fs.mkdir(path.dirname(file), { recursive: true }))
  yield* Effect.promise(() => fs.writeFile(file, text))
  const server = yield* startServer(path.dirname(file))
  const patch = (providers: unknown) =>
    Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ providers }),
      }),
    ).pipe(Effect.map((response) => response.status))
  const settings = (id: string) =>
    Effect.promise(async () => {
      const response = await fetch(new URL("/api/config", server.base), { headers: server.headers })
      const entries = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(await response.json())
      return entries.find((entry) => entry.type === "document" && entry.path === file)
    }).pipe(Effect.map((entry) => (entry?.type === "document" ? entry.info.providers?.[id]?.settings : undefined)))
  return { patch, settings, text: Effect.promise(() => fs.readFile(file, "utf8")) }
})

it.live("sets and clears provider timeouts without replacing unrelated JSONC", () =>
  Effect.gen(function* () {
    const original = `{
  // keep this comment
  "providers": {
    "openai": {
      "settings": {
        "baseURL": "https://proxy.test/v1" // and this one
      }
    }
  }
}
`
    const config = yield* start(original)

    expect(
      yield* config.patch({
        openai: { settings: { headerTimeout: 120_000, chunkTimeout: 120_000 } },
        "claude-agent": { settings: { headerTimeout: 300_000 } },
      }),
    ).toBe(204)
    expect(yield* config.settings("openai")).toEqual({
      baseURL: "https://proxy.test/v1",
      headerTimeout: 120_000,
      chunkTimeout: 120_000,
    })
    expect(yield* config.settings("claude-agent")).toEqual({ headerTimeout: 300_000 })

    expect(yield* config.patch({ openai: { settings: { headerTimeout: null } } })).toBe(204)
    expect(yield* config.settings("openai")).toEqual({ baseURL: "https://proxy.test/v1", chunkTimeout: 120_000 })

    expect(
      yield* config.patch({
        openai: { settings: { chunkTimeout: null } },
        "claude-agent": { settings: { headerTimeout: null, chunkTimeout: null } },
      }),
    ).toBe(204)
    expect(yield* config.text).toBe(original)
  }),
)

it.live("keeps the other V1 provider options when it sets a timeout", () =>
  Effect.gen(function* () {
    const config = yield* start(`{
  "provider": {
    "anthropic": { "options": { "baseURL": "https://proxy.test/v1" } },
    "azure-cognitive-services": { "options": { "baseURL": "https://azure.test/v1" } }
  }
}
`)
    const limits = { headerTimeout: 120_000, chunkTimeout: 120_000 }

    expect(yield* config.patch({ anthropic: { settings: limits }, azure: { settings: limits } })).toBe(204)
    expect(yield* config.settings("anthropic")).toEqual({ baseURL: "https://proxy.test/v1", ...limits })
    expect(yield* config.settings("azure")).toEqual({ baseURL: "https://azure.test/v1", ...limits })
  }),
)

it.live("rejects a provider timeout that is not a positive whole number", () =>
  Effect.gen(function* () {
    const config = yield* start("{}\n")
    for (const headerTimeout of [0, -1, 1.5, "120000"])
      expect(yield* config.patch({ openai: { settings: { headerTimeout } } })).toBe(400)
    expect(yield* config.text).toBe("{}\n")
  }),
)