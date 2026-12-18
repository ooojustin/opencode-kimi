import { Credential, Integration, Model, type Connection, type Plugin } from "@opencode/plugin"
import { ensureFreshSqliteAuth } from "./auth-refresh.ts"
import type { OAuthAuth } from "./auth-store.ts"
import { API_BASE_URL, KIMI_OAUTH_METHOD_ID, PROVIDER_ID } from "./constants.ts"
import { kimiHeaders } from "./headers.ts"
import { applyKimiBodyFields, applyKimiHeaders, resolveKimiBodyFields, variantsFor } from "./kimi-request.ts"
import { listModels, pollDeviceToken, startDeviceAuth, type KimiModelInfo } from "./oauth.ts"
import { fetchUsage, parseUsagePayload } from "./usage.ts"
import { UsageRpc } from "./usage-rpc.ts"

const NATIVE_PACKAGE = "@opencode/ai/providers/openai-compatible"
const COMPLETIONS_URL = `${API_BASE_URL}/chat/completions`
// OpenCode imports unrecognized V1 OAuth integrations under this method ID.
const METHOD_ID = Integration.MethodID.make(KIMI_OAUTH_METHOD_ID)
const PROVIDER_NAME = "Kimi Code"
const MODEL_HOOK = { providerID: PROVIDER_ID }

function reasoningOptions(settings?: Readonly<Record<string, unknown>>) {
  const effort = settings?.reasoning_effort ?? settings?.reasoningEffort
  return {
    ...(typeof effort === "string" && { reasoning_effort: effort }),
    ...(settings?.thinking !== undefined && { thinking: settings.thinking }),
  }
}

export const setupV2: Plugin.Plugin["setup"] = async (ctx) => {
  const controller = new AbortController()
  const codingHeaders = kimiHeaders()
  let discovered: { connection: Connection.CredentialInfo; access: string; models: KimiModelInfo[] } | undefined
  let pending: { credentialID: string; access: string; ticket: symbol; load: Promise<void> } | undefined
  const attempts = new WeakMap<Request, { connection: Connection.CredentialInfo; access: string }>()

  async function activeOAuth() {
    const connection = await ctx.integration.connection.active(PROVIDER_ID)
    if (connection?.type !== "credential" || connection.method !== KIMI_OAUTH_METHOD_ID) return
    return { ...connection, id: Credential.ID.make(connection.id) }
  }

  async function requireOAuth() {
    const connection = await activeOAuth()
    if (!connection) throw new Error(`Kimi is not authenticated. Run \`opencode auth login ${PROVIDER_ID}\` first.`)
    return connection
  }

  async function discover(connection: Connection.CredentialInfo, auth: OAuthAuth) {
    if (discovered?.connection.id === connection.id && discovered.access === auth.access) return
    if (pending?.credentialID === connection.id && pending.access === auth.access) return pending.load
    const ticket = Symbol()
    const load = (async () => {
      try {
        const models = await listModels(auth.access)
        if (controller.signal.aborted || (await activeOAuth())?.id !== connection.id || pending?.ticket !== ticket) return
        const changed =
          discovered?.connection.id !== connection.id || JSON.stringify(discovered.models) !== JSON.stringify(models)
        discovered = { connection, access: auth.access, models }
        if (changed) await ctx.provider.reload()
      } catch {
        // Keep this account's last successful discovery through transient failures.
      }
    })()
    pending = { credentialID: connection.id, access: auth.access, ticket, load }
    try {
      await load
    } finally {
      if (pending?.load === load) pending = undefined
    }
  }

  await ctx.integration.transform((editor) => {
    editor.update(PROVIDER_ID, (integration) => {
      integration.name = PROVIDER_NAME
    })
    for (const method of editor.method.list(PROVIDER_ID)) {
      if (method.type !== "oauth" || method.id !== METHOD_ID) editor.method.remove(PROVIDER_ID, method)
    }
    editor.method.update({
      integrationID: PROVIDER_ID,
      method: { id: METHOD_ID, type: "oauth", label: "Kimi Code (device flow)" },
      authorize: async () => {
        const device = await startDeviceAuth()
        return {
          url: device.verification_uri_complete ?? device.verification_uri,
          instructions: `Open the URL above and approve code ${device.user_code}.`,
          mode: "auto",
          expiresAt: Date.now() + device.expires_in * 1000,
          callback: pollDeviceToken(device).then((tokens) => ({
            type: "oauth",
            methodID: METHOD_ID,
            access: tokens.access_token,
            refresh: tokens.refresh_token,
            expires: Date.now() + tokens.expires_in * 1000,
          })),
        }
      },
    })
  })

  await ctx.provider.transform((editor) => {
    const configured = editor.get(PROVIDER_ID)
    editor.update(PROVIDER_ID, (provider) => {
      provider.name = configured?.provider.name ?? PROVIDER_NAME
      provider.integrationID = Integration.ID.make(PROVIDER_ID)
      provider.package = NATIVE_PACKAGE
      provider.settings = { ...provider.settings, baseURL: API_BASE_URL, provider: PROVIDER_ID, transport: "http" }
      provider.headers = { ...provider.headers, ...codingHeaders }
      provider.compatibility = {
        ...provider.compatibility,
        reasoningField: "reasoning_content",
        maxTokensField: "max_completion_tokens",
        supportsPromptCacheKey: true,
      }
    })

    const inventory = discovered
    const models = new Map(inventory?.models.map((model) => [model.id, model]))
    const ids = new Set(configured?.models.keys())
    for (const id of models.keys()) ids.add(id)
    for (const id of ids) {
      editor.models.update(PROVIDER_ID, id, (model) => {
        const info = models.get(id)
        model.modelID = Model.ID.make(id)
        model.package = NATIVE_PACKAGE
        model.settings = { ...model.settings, baseURL: API_BASE_URL }
        model.body = { ...reasoningOptions(model.settings), ...model.body }
        if (info) {
          const configuredModel = configured?.models.has(id) ?? false
          if (info.display_name && model.name === id) model.name = info.display_name
          if (info.context_length && info.context_length > 0 && (!configuredModel || model.limit.context === 0)) {
            model.limit.context = info.context_length
          }
          const input = new Set(model.capabilities.input)
          for (const [kind, supported] of [
            ["image", info.supports_image_in],
            ["video", info.supports_video_in],
          ] as const) {
            if (supported === true) input.add(kind)
            if (supported === false || (supported === undefined && !configuredModel)) input.delete(kind)
          }
          model.capabilities.input = [...input]
        }
        const variants = new Map(
          Object.entries(variantsFor(info ?? { id })).map(([id, body]) => [
            id,
            { id: Model.VariantID.make(id), body },
          ]),
        )
        for (const variant of model.variants) {
          const defaultBody = variants.get(variant.id)?.body
          variants.set(variant.id, {
            ...variant,
            body: { ...defaultBody, ...reasoningOptions(variant.settings), ...variant.body },
          })
        }
        if (info?.supports_thinking_type === "only") variants.delete("off")
        model.variants = [...variants.values()]
      })
    }
    const provider = editor.get(PROVIDER_ID)
    if (provider && inventory) {
      editor.add({ info: provider.provider, models: [...provider.models.values()], sourceConnection: inventory.connection })
    }
  })

  await ctx.session.hook("http.request", async (event) => {
    if (event.model.providerID !== PROVIDER_ID) return
    if (event.request.url !== COMPLETIONS_URL || event.request.method !== "POST") {
      throw new Error("Unexpected Kimi completion destination.")
    }
    const connection = await requireOAuth()
    const auth = await ensureFreshSqliteAuth(connection.id)
    await discover(connection, auth)
    const info = discovered?.connection.id === connection.id
      ? discovered.models.find((item) => item.id === event.model.id)
      : undefined
    const body: unknown = await event.request.clone().json()
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid Kimi completion body.")
    const options = body as Record<string, unknown>
    const fields = resolveKimiBodyFields({
      sessionID: event.sessionID,
      model: { ...event.model, options },
      message: { model: {} },
    }, info)
    if (fields) applyKimiBodyFields(options, fields)
    const headers = new Headers(event.request.headers)
    headers.delete("content-length")
    headers.delete("x-api-key")
    applyKimiHeaders(headers, auth.access)
    event.request = new Request(event.request, { headers, body: JSON.stringify(options), redirect: "error" })
    attempts.set(event.request, { connection, access: auth.access })
  }, MODEL_HOOK)

  await ctx.session.hook("http.response", async (event) => {
    if (event.response.status !== 401) return
    const attempt = attempts.get(event.request)
    if (!attempt) return
    attempts.delete(event.request)
    await event.response.body?.cancel()
    const auth = await ensureFreshSqliteAuth(attempt.connection.id, attempt.access)
    await discover(attempt.connection, auth)
    const headers = new Headers(event.request.headers)
    applyKimiHeaders(headers, auth.access)
    event.response = await fetch(new Request(event.request, { headers, redirect: "error" }), {
      signal: AbortSignal.any([event.request.signal, controller.signal, AbortSignal.timeout(120_000)]),
    })
  }, MODEL_HOOK)

  await ctx.rpc.register(UsageRpc, {
    usage: async (_input, context) => {
      try {
        const connection = await requireOAuth()
        const auth = await ensureFreshSqliteAuth(connection.id)
        return parseUsagePayload(await fetchUsage(auth.access))
      } catch {
        return context.error("unavailable", "Failed to fetch Kimi usage. Check the Kimi Code login.", {})
      }
    },
  })

  async function refreshDiscovery() {
    const connection = await activeOAuth()
    if (discovered && discovered.connection.id !== connection?.id) {
      discovered = undefined
      await ctx.provider.reload()
    }
    if (!connection || controller.signal.aborted) return
    try {
      await discover(connection, await ensureFreshSqliteAuth(connection.id))
    } catch {
      // Login and request hooks still work when discovery cannot warm the catalog.
    }
  }

  void refreshDiscovery().catch(() => {})
  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ["credential.switched"], signal: controller.signal })) {
      if (event.data.integrationID === PROVIDER_ID) await refreshDiscovery()
    }
  })().catch(() => {})
  return () => controller.abort()
}
