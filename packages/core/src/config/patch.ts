export * as ConfigPatch from "./patch.js"

import type { Patch } from "@opencode/schema/config"
import { isRecord } from "@opencode/util/record"
import { applyEdits, modify, parse } from "jsonc-parser"
import { ConfigMigrateV1 } from "../v1/config/migrate.js"

export function apply(text: string, patch: Patch) {
  const withShell = patch.shell !== undefined ? editConfigJson(text, ["shell"], patch.shell ?? undefined) : text
  const withWorktree =
    patch.worktree !== undefined ? editConfigJson(withShell, ["worktree"], patch.worktree ?? undefined) : withShell
  const withAgents = patch.agents
    ? Object.entries(patch.agents).reduce(
        (current, [id, agent]) =>
          agent.model === undefined ? current : applyAgentModelPatch(current, id, agent.model),
        withWorktree,
      )
    : withWorktree
  const withProviders = Object.entries(patch.providers ?? {}).reduce(
    (current, [id, provider]) =>
      applyProviderTimeout(
        applyProviderTimeout(current, id, "headerTimeout", provider.settings?.headerTimeout),
        id,
        "chunkTimeout",
        provider.settings?.chunkTimeout,
      ),
    withAgents,
  )
  const withMcpApps =
    patch.experimental?.mcp_apps === undefined
      ? withProviders
      : editConfigJson(withProviders, ["experimental", "mcp_apps"], patch.experimental.mcp_apps ?? undefined)
  if (patch.experimental?.remote_gui_plugins === undefined) return withMcpApps
  return editConfigJson(
    withMcpApps,
    ["experimental", "remote_gui_plugins"],
    patch.experimental.remote_gui_plugins ?? undefined,
  )
}

function applyAgentModelPatch(text: string, id: string, model: string | null) {
  const parsed: unknown = parse(text, [], { allowTrailingComma: true })
  if (!isRecord(parsed)) return model !== null ? editConfigJson(text, ["agents", id, "model"], model) : text
  const nativeAgent = ownRecord(parsed.agents, id)
  const legacyRoots = legacyAgentRoots(parsed, id)

  // Edit legacy V1 `agent.<id>` / `mode.<id>` entries in place when no native `agents.<id>` exists,
  // avoiding a duplicate native block that would silently shadow later edits to the legacy entry.
  if (!nativeAgent && legacyRoots.length > 0) {
    if (model !== null) {
      const target = legacyRoots[0]!
      const entry = ownRecord(parsed[target], id)!
      const [base, variant] = splitModelVariant(model)
      const withModel = editConfigJson(text, [target, id, "model"], base)
      if (variant) return editConfigJson(withModel, [target, id, "variant"], variant)
      return Object.hasOwn(entry, "variant") ? editConfigJson(withModel, [target, id, "variant"], undefined) : withModel
    }

    const cleared = legacyRoots.reduce((current, root) => {
      const entry = ownRecord(parsed[root], id)
      const withoutModel =
        entry && Object.hasOwn(entry, "model") ? editConfigJson(current, [root, id, "model"], undefined) : current
      const withoutVariant =
        entry && Object.hasOwn(entry, "variant")
          ? editConfigJson(withoutModel, [root, id, "variant"], undefined)
          : withoutModel
      return pruneEmptyObjectPath(withoutVariant, [root, id])
    }, text)
    if (id === "title" && typeof parsed.small_model === "string")
      return editConfigJson(cleared, ["agents", "title"], {})
    return cleared
  }

  if (model !== null) return editConfigJson(text, ["agents", id, "model"], model)

  const withoutModel =
    nativeAgent && Object.hasOwn(nativeAgent, "model") ? editConfigJson(text, ["agents", id, "model"], undefined) : text
  // Keep an explicit native `agents.<id>` when legacy V1 keys still supply a model (such as `small_model`
  // for `title`, or a legacy block alongside a native one) without deleting the legacy keys.
  if (hasLegacyAgentModel(parsed, id))
    return nativeAgent ? withoutModel : editConfigJson(withoutModel, ["agents", id], {})
  return nativeAgent ? pruneEmptyObjectPath(withoutModel, ["agents", id]) : withoutModel
}

function applyProviderTimeout(
  text: string,
  id: string,
  key: "headerTimeout" | "chunkTimeout",
  value: number | null | undefined,
) {
  if (value === undefined) return text
  const settings = providerSettingsPath(parse(text, [], { allowTrailingComma: true }), id)
  const jsonPath = [...settings, key]
  if (value !== null) return editConfigJson(text, jsonPath, value)
  return hasConfigPath(text, jsonPath)
    ? pruneEmptyObjectPath(editConfigJson(text, jsonPath, undefined), settings)
    : text
}

// A native `providers.<id>` replaces a whole V1 `provider.<id>`, including its base URL and key, so edit the V1 entry
// in place when it is the only one.
function providerSettingsPath(parsed: unknown, id: string) {
  const legacy = isRecord(parsed) && !ownRecord(parsed.providers, id) ? parsed.provider : undefined
  if (!isRecord(legacy)) return ["providers", id, "settings"]
  const name = ownRecord(legacy, id)
    ? id
    : Object.keys(legacy).findLast((name) => ConfigMigrateV1.providerID(name) === id && ownRecord(legacy, name))
  return name === undefined ? ["providers", id, "settings"] : ["provider", name, "options"]
}

function ownRecord(parent: unknown, key: string) {
  if (!isRecord(parent) || !Object.hasOwn(parent, key)) return undefined
  const value = parent[key]
  return isRecord(value) ? value : undefined
}

function legacyAgentRoots(parsed: Record<string, unknown>, id: string): readonly ("mode" | "agent")[] {
  // `mode` outranks `agent` in ConfigNormalize, so list it first.
  const roots: ("mode" | "agent")[] = []
  if (ownRecord(parsed.mode, id)) roots.push("mode")
  if (ownRecord(parsed.agent, id)) roots.push("agent")
  return roots
}

function hasLegacyAgentModel(parsed: Record<string, unknown>, id: string) {
  if (id === "title" && typeof parsed.small_model === "string") return true
  return legacyAgentRoots(parsed, id).some((root) => ownRecord(parsed[root], id)?.model !== undefined)
}

function splitModelVariant(model: string): readonly [string, string | undefined] {
  const hash = model.indexOf("#")
  if (hash === -1) return [model, undefined]
  return [model.slice(0, hash), model.slice(hash + 1) || undefined]
}

function pruneEmptyObjectPath(text: string, jsonPath: readonly string[]): string {
  if (jsonPath.length === 0) return text
  const parsed: unknown = parse(text, [], { allowTrailingComma: true })
  const value = jsonPath.reduce<unknown>((current, segment) => ownRecord(current, segment), parsed)
  if (!isRecord(value) || Object.keys(value).length > 0) return text
  return pruneEmptyObjectPath(editConfigJson(text, [...jsonPath], undefined), jsonPath.slice(0, -1))
}

function editConfigJson(text: string, jsonPath: string[], value: unknown) {
  if (value === undefined && !hasConfigPath(text, jsonPath)) return text
  return applyEdits(text, modify(text, jsonPath, value, { formattingOptions: { tabSize: 2, insertSpaces: true } }))
}

function hasConfigPath(text: string, jsonPath: string[]) {
  let current: unknown = parse(text, [], { allowTrailingComma: true })
  for (const segment of jsonPath) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return false
    current = current[segment]
  }
  return true
}
