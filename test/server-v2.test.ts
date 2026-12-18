import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Model, Provider, type Plugin } from "@opencode/plugin"
import type { IntegrationEditor, IntegrationOAuthMethodRegistration } from "@opencode/plugin/promise/integration"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import type { SessionHttpRequest, SessionHttpResponse } from "@opencode/plugin/promise/session"
import { API_BASE_URL, KIMI_OAUTH_METHOD_ID, OAUTH_DEVICE_AUTH_URL, OAUTH_TOKEN_URL, PROVIDER_ID } from "../src/constants.ts"
import { setupV2 } from "../src/server-v2.ts"
import { installFetchMock, parseForm } from "./_util/fetchMock.ts"

const credentialID = "fixture-kimi"
const modelID = "kimi-k3-fixture"
const ref = Model.Ref.parse(`${PROVIDER_ID}/${modelID}#max`)
const source = {
  id: modelID,
  display_name: "Kimi K3",
  context_length: 512_000,
  supports_thinking_type: "only",
  supports_image_in: true,
  supports_video_in: true,
  think_efforts: { valid_efforts: ["low", "high", "max"], default_effort: "high" },
}

let restore: (() => void) | undefined
let cleanup: Plugin.Cleanup | void
let root: string | undefined
let previousDB: string | undefined

afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  restore?.()
  restore = undefined
  if (root) {
    if (previousDB === undefined) delete process.env.OPENCODE_DB
    else process.env.OPENCODE_DB = previousDB
    await rm(root, { recursive: true, force: true })
    root = undefined
  }
})

async function fixture() {
  const oauth: IntegrationOAuthMethodRegistration[] = []
  let providerTransform: ((editor: ProviderEditor) => void) | undefined
  let before: ((event: SessionHttpRequest) => Promise<void>) | undefined
  let after: ((event: SessionHttpResponse) => Promise<void>) | undefined
  let connected = false
  let resolveReady: (() => void) | undefined
  // Keep startup warmup independent of the connection set by an individual test.
  const ready = new Promise<void>((resolve) => { resolveReady = resolve })
  const ctx = {
    integration: {
      transform: async (transform: (editor: IntegrationEditor) => void) => {
        transform({
          list: () => [],
          get: () => undefined,
          update: () => {},
          remove: () => {},
          method: {
            list: () => [],
            update: (entry) => { if ("authorize" in entry) oauth.push(entry) },
            remove: () => {},
          },
        } as IntegrationEditor)
      },
      connection: {
        active: async () => {
          if (!connected) {
            resolveReady?.()
            return
          }
          return { type: "credential", method: "oauth", id: credentialID, label: "Fixture" }
        },
      },
    },
    provider: {
      transform: async (transform: (editor: ProviderEditor) => void) => { providerTransform = transform },
      reload: async () => {},
    },
    session: {
      hook: async (
        name: string,
        hook: ((event: SessionHttpRequest) => Promise<void>) | ((event: SessionHttpResponse) => Promise<void>),
        scope: { providerID: string },
      ) => {
        expect(scope.providerID).toBe(PROVIDER_ID)
        if (name === "http.request") before = hook as typeof before
        if (name === "http.response") after = hook as typeof after
      },
    },
    rpc: { register: async () => {} },
    event: { subscribe: async function* () {} },
  }
  cleanup = await setupV2(ctx as unknown as Plugin.Context)
  await ready
  return {
    method: oauth[0]!,
    connect: () => { connected = true },
    request: before!,
    response: after!,
    catalog() {
      const models = new Map<string, Model.Info>()
      const provider = Provider.Info.empty(Provider.ID.make(PROVIDER_ID))
      let sourceAccount: string | undefined
      const record = { provider, models }
      providerTransform?.({
        list: () => [record],
        get: () => record,
        remove: () => {},
        update: (_id, update) => update(provider),
        add: (record) => { sourceAccount = record.sourceConnection?.type === "credential" ? record.sourceConnection.id : undefined },
        models: {
          set: () => {},
          remove: () => {},
          update: (_providerID, id, update) => {
            const model = Model.Info.default(Provider.ID.make(PROVIDER_ID), Model.ID.make(id))
            const draft = { ...model, capabilities: { ...model.capabilities, input: [...model.capabilities.input], output: [...model.capabilities.output] }, variants: [], cost: [] }
            update(draft)
            models.set(id, draft)
          },
        },
      } as ProviderEditor)
      return { provider, models, sourceAccount }
    },
  }
}

test("V2 registers the imported OAuth method and returns the device approval credential to OpenCode", async () => {
  const mock = installFetchMock((call) => {
    if (call.url === OAUTH_DEVICE_AUTH_URL) {
      return {
        body: { user_code: "FIXTURE", device_code: "device-fixture", verification_uri: "https://example.com/verify", expires_in: 120, interval: 1 },
      }
    }
    expect(call.url).toBe(OAUTH_TOKEN_URL)
    expect(parseForm(call.body).device_code).toBe("device-fixture")
    return { body: { access_token: "login", refresh_token: "refresh", expires_in: 900 } }
  })
  restore = mock.restore
  const hooks = await fixture()
  expect(hooks.method.integrationID).toBe(PROVIDER_ID)
  expect(hooks.method.method.id).toBe(KIMI_OAUTH_METHOD_ID)
  const approval = await hooks.method.authorize({})
  expect(approval.url).toBe("https://example.com/verify")
  expect(approval.instructions).toContain("FIXTURE")
  if (approval.mode !== "auto") throw new Error("Expected device polling")
  expect(await approval.callback).toMatchObject({ type: "oauth", methodID: KIMI_OAUTH_METHOD_ID, access: "login", refresh: "refresh" })
})

test("V2 discovers its account models and retries one coding request with the SQLite-rotated token", async () => {
  root = await mkdtemp(join(tmpdir(), "kimi-v2-server-test-"))
  previousDB = process.env.OPENCODE_DB
  process.env.OPENCODE_DB = join(root, "opencode.db")
  const db = new Database(process.env.OPENCODE_DB)
  try {
    db.run(`
      CREATE TABLE credential (
        id TEXT PRIMARY KEY, integration_id TEXT, value TEXT,
        active INTEGER, time_created INTEGER, time_updated INTEGER
      )
    `)
    db.query("INSERT INTO credential VALUES (?, ?, ?, 1, 0, 0)").run(
      credentialID,
      PROVIDER_ID,
      JSON.stringify({ type: "oauth", methodID: KIMI_OAUTH_METHOD_ID, access: "old", refresh: "rotating", expires: Date.now() + 900_000 }),
    )

    const completionsURL = `${API_BASE_URL}/chat/completions`
    const mock = installFetchMock((call) => {
      if (call.url === `${API_BASE_URL}/models`) return { body: { data: [source] } }
      if (call.url === OAUTH_TOKEN_URL) {
        expect(parseForm(call.body).refresh_token).toBe("rotating")
        return { body: { access_token: "new", refresh_token: "next", expires_in: 900 } }
      }
      expect(call.url).toBe(completionsURL)
      expect(call.headers.authorization).toBe("Bearer new")
      return { status: 401 }
    })
    restore = mock.restore
    const hooks = await fixture()
    hooks.connect()

    const request = {
      sessionID: "ses_fixture",
      agent: "build",
      model: ref,
      kind: "primary",
      request: new Request(completionsURL, {
        method: "POST",
        headers: { Authorization: "Bearer discard", "X-Api-Key": "discard", "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelID, reasoning_effort: "max", max_completion_tokens: 32000 }),
      }),
    } as SessionHttpRequest
    await hooks.request(request)
    expect(request.request.headers.get("authorization")).toBe("Bearer old")
    expect(request.request.headers.get("x-api-key")).toBeNull()
    expect(request.request.headers.get("user-agent")).toStartWith("KimiCLI/")
    const wire = await request.request.clone().json()
    expect(wire).toEqual({
      model: modelID,
      thinking: { type: "enabled" },
      reasoning_effort: "max",
      max_completion_tokens: 32000,
      prompt_cache_key: "ses_fixture",
    })

    const catalog = hooks.catalog()
    expect(catalog.sourceAccount).toBe(credentialID)
    expect(catalog.provider.compatibility?.reasoningField).toBe("reasoning_content")
    const model = catalog.models.get(modelID)
    expect(model?.name).toBe("Kimi K3")
    expect(model?.limit.context).toBe(512_000)
    expect(model?.capabilities.input).toEqual(["text", "image", "video"])
    expect(model?.variants.map(({ id }) => id)).toEqual(["auto", "low", "high", "max"])

    const event = { ...request, response: new Response(null, { status: 401 }) }
    await hooks.response(event)
    await hooks.response(event)
    expect(event.response.status).toBe(401)
    const retries = mock.calls.filter((call) => call.url === completionsURL)
    expect(retries).toHaveLength(1)
    expect(JSON.parse(retries[0]!.body!)).toEqual(wire)
    expect(mock.calls.filter((call) => call.url === OAUTH_TOKEN_URL)).toHaveLength(1)
    const stored = db.query<{ value: string }, []>("SELECT value FROM credential").get()
    expect(JSON.parse(stored!.value)).toMatchObject({ methodID: KIMI_OAUTH_METHOD_ID, access: "new", refresh: "next" })

    const foreign = { ...request, request: new Request("https://example.com/chat/completions", { method: "POST" }) }
    await expect(hooks.request(foreign)).rejects.toThrow("Unexpected Kimi completion destination.")
  } finally {
    db.close()
  }
})
