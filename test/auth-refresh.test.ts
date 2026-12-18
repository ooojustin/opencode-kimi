import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, expect, test } from "bun:test"
import { ensureFreshSqliteAuth, ensureFreshStoredAuth } from "../src/auth-refresh.ts"
import { KIMI_OAUTH_METHOD_ID, PROVIDER_ID } from "../src/constants.ts"
import { installFetchMock } from "./_util/fetchMock.ts"

let mock: ReturnType<typeof installFetchMock> | undefined
let root: string | undefined
let previousXdgDataHome: string | undefined
let previousDb: string | undefined

afterEach(async () => {
  mock?.restore()
  mock = undefined
  if (root) await fs.rm(root, { recursive: true, force: true })
  root = undefined
  if (previousXdgDataHome === undefined) {
    delete process.env.XDG_DATA_HOME
  } else {
    process.env.XDG_DATA_HOME = previousXdgDataHome
  }
  previousXdgDataHome = undefined
  if (previousDb === undefined) {
    delete process.env.OPENCODE_DB
  } else {
    process.env.OPENCODE_DB = previousDb
  }
  previousDb = undefined
})

function authStorePath(base: string) {
  return path.join(base, "opencode", "auth.json")
}

function refreshLockPath(base: string) {
  return `${authStorePath(base)}.${PROVIDER_ID}.refresh.lock`
}

async function writeAuthStore(base: string, entry: unknown) {
  await fs.mkdir(path.dirname(authStorePath(base)), { recursive: true })
  await fs.writeFile(authStorePath(base), JSON.stringify({ [PROVIDER_ID]: entry }), "utf8")
}

async function useIsolatedStore() {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-kimi-auth-refresh-"))
  previousXdgDataHome = process.env.XDG_DATA_HOME
  previousDb = process.env.OPENCODE_DB
  process.env.XDG_DATA_HOME = root
  delete process.env.OPENCODE_DB
  await fs.mkdir(path.dirname(authStorePath(root)), { recursive: true })
  return root
}

test("ensureFreshStoredAuth refreshes expiring auth and persists it", async () => {
  const base = await useIsolatedStore()
  using db = new Database(path.join(base, "opencode", "opencode.db"))
  db.run("CREATE TABLE session (id TEXT PRIMARY KEY)")
  await writeAuthStore(base, {
    type: "oauth",
    access: "stale",
    refresh: "refresh-1",
    expires: Date.now() - 1_000,
  })

  mock = installFetchMock(() => ({
    body: {
      access_token: "fresh",
      refresh_token: "refresh-2",
      token_type: "Bearer",
      expires_in: 900,
    },
  }))

  const auth = await ensureFreshStoredAuth()
  expect(auth.access).toBe("fresh")
  expect(auth.refresh).toBe("refresh-2")

  const stored = JSON.parse(await fs.readFile(authStorePath(base), "utf8")) as Record<string, any>
  expect(stored[PROVIDER_ID].access).toBe("fresh")
  expect(stored[PROVIDER_ID].refresh).toBe("refresh-2")
  expect(mock.calls).toHaveLength(1)
})

test("ensureFreshStoredAuth removes stale refresh locks", async () => {
  const base = await useIsolatedStore()
  await writeAuthStore(base, {
    type: "oauth",
    access: "stale",
    refresh: "refresh-1",
    expires: Date.now() - 1_000,
  })

  const lockDir = refreshLockPath(base)
  await fs.mkdir(lockDir)
  await fs.writeFile(path.join(lockDir, "owner.json"), JSON.stringify({ token: "dead" }), "utf8")
  const stale = new Date(Date.now() - 180_000)
  await fs.utimes(path.join(lockDir, "owner.json"), stale, stale)
  await fs.utimes(lockDir, stale, stale)

  mock = installFetchMock(() => ({
    body: {
      access_token: "fresh",
      refresh_token: "refresh-2",
      token_type: "Bearer",
      expires_in: 900,
    },
  }))

  const auth = await ensureFreshStoredAuth()
  expect(auth.access).toBe("fresh")
  expect(
    await fs
      .access(lockDir)
      .then(() => true)
      .catch(() => false),
  ).toBe(false)
  expect(mock.calls).toHaveLength(1)
})

test("ensureFreshStoredAuth does not fail when cleanup cannot verify lock ownership", async () => {
  const base = await useIsolatedStore()
  await writeAuthStore(base, {
    type: "oauth",
    access: "stale",
    refresh: "refresh-1",
    expires: Date.now() - 1_000,
  })

  mock = installFetchMock(async () => {
    await fs.writeFile(path.join(refreshLockPath(base), "owner.json"), "{", "utf8")
    return {
      body: {
        access_token: "fresh",
        refresh_token: "refresh-2",
        token_type: "Bearer",
        expires_in: 900,
      },
    }
  })

  const auth = await ensureFreshStoredAuth()
  expect(auth.access).toBe("fresh")
  expect(mock.calls).toHaveLength(1)
})

function openFixtureDatabase(base: string, filename = "opencode.db") {
  const db = new Database(path.resolve(base, "opencode", filename))
  // OpenCode 2.2.6, 20260611192811_lush_chimera.
  db.run(`
    CREATE TABLE credential (
      id TEXT PRIMARY KEY,
      integration_id TEXT,
      label TEXT NOT NULL,
      value TEXT NOT NULL,
      connector_id TEXT,
      method_id TEXT,
      active INTEGER,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL
    )
  `)
  db.run("PRAGMA journal_mode = WAL")
  return db
}

function oauthFixture(access: string, expires = Date.now() - 1000) {
  return { type: "oauth", methodID: KIMI_OAUTH_METHOD_ID, access, refresh: `${access}-refresh`, expires }
}

function seedCredential(db: Database, id: string, auth: unknown, active: number | null, created: number) {
  db.query(`
    INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, PROVIDER_ID, id, JSON.stringify(auth), active, created, created)
}

function getValue(db: Database, id: string): unknown {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM credential WHERE id = ?").get(id)
  return row ? JSON.parse(row.value) : undefined
}

function rotatedTokenResponse() {
  return {
    body: { access_token: "rotated", refresh_token: "rotated-refresh", token_type: "Bearer", expires_in: 900 },
  }
}

test("standalone and V2 request refresh share one rotation for the active SQLite account", async () => {
  const base = await useIsolatedStore()
  using db = openFixtureDatabase(base, "custom.db")
  process.env.OPENCODE_DB = "custom.db"
  const active = { ...oauthFixture("active"), metadata: { accountID: "fixture" } }
  const inactive = oauthFixture("inactive")
  seedCredential(db, "cred_active", active, 1, 1)
  seedCredential(db, "cred_inactive", inactive, 0, 2)
  await writeAuthStore(base, oauthFixture("legacy", Date.now() + 900_000))
  const legacyPath = authStorePath(base)
  const original = await fs.readFile(legacyPath, "utf8")
  mock = installFetchMock(() => rotatedTokenResponse())

  const [standalone, server] = await Promise.all([ensureFreshStoredAuth(), ensureFreshSqliteAuth("cred_active", "active")])

  expect(standalone.access).toBe("rotated")
  expect(server.access).toBe("rotated")
  expect(mock.calls).toHaveLength(1)
  expect(getValue(db, "cred_active")).toEqual({
    ...active,
    access: "rotated",
    refresh: "rotated-refresh",
    expires: standalone.expires,
  })
  expect(getValue(db, "cred_inactive")).toEqual(inactive)
  expect((await ensureFreshStoredAuth("v1")).access).toBe("legacy")
  expect(await fs.readFile(legacyPath, "utf8")).toBe(original)
})

test("standalone selects the newest imported credential when no account is marked active", async () => {
  const base = await useIsolatedStore()
  using db = openFixtureDatabase(base)
  const expires = Date.now() + 900_000
  seedCredential(db, "cred_old", oauthFixture("old", expires), null, 1)
  seedCredential(db, "cred_new", oauthFixture("new", expires), null, 2)
  mock = installFetchMock(() => {
    throw new Error("Unexpected OAuth exchange")
  })

  expect((await ensureFreshStoredAuth("v2")).access).toBe("new")
  expect((await ensureFreshSqliteAuth("cred_old")).access).toBe("old")
  expect(mock.calls).toHaveLength(0)
})

test("a V2 401 refreshes the rejected unexpired access token only once", async () => {
  const base = await useIsolatedStore()
  using db = openFixtureDatabase(base)
  const original = oauthFixture("rejected", Date.now() + 900_000)
  seedCredential(db, "cred_kimi", original, 1, 1)
  mock = installFetchMock(() => rotatedTokenResponse())

  expect((await ensureFreshSqliteAuth("cred_kimi")).access).toBe("rejected")
  await Promise.all([
    ensureFreshSqliteAuth("cred_kimi", "rejected"),
    ensureFreshSqliteAuth("cred_kimi", "rejected"),
  ])
  expect((await ensureFreshSqliteAuth("cred_kimi", "rejected")).access).toBe("rotated")
  expect(mock.calls).toHaveLength(1)
})

test("SQLite refresh preserves a token chain replaced while the OAuth exchange is in flight", async () => {
  const base = await useIsolatedStore()
  using db = openFixtureDatabase(base)
  seedCredential(db, "cred_kimi", oauthFixture("original"), 1, 1)
  const replacement = oauthFixture("replacement", Date.now() + 900_000)
  mock = installFetchMock(() => {
    db.query("UPDATE credential SET value = ? WHERE id = ?").run(JSON.stringify(replacement), "cred_kimi")
    return rotatedTokenResponse()
  })

  expect((await ensureFreshSqliteAuth("cred_kimi")).access).toBe("replacement")
  expect(getValue(db, "cred_kimi")).toEqual(replacement)
})

test("SQLite logout during refresh does not recreate the row or retry against legacy auth", async () => {
  const base = await useIsolatedStore()
  using db = openFixtureDatabase(base)
  seedCredential(db, "cred_kimi", oauthFixture("original"), 1, 1)
  await writeAuthStore(base, oauthFixture("stale-legacy"))
  const original = await fs.readFile(authStorePath(base), "utf8")
  mock = installFetchMock(() => {
    db.query("DELETE FROM credential WHERE id = ?").run("cred_kimi")
    return rotatedTokenResponse()
  })

  await expect(ensureFreshSqliteAuth("cred_kimi")).rejects.toThrow("Kimi is not authenticated")
  await expect(ensureFreshStoredAuth()).rejects.toThrow("Kimi is not authenticated")
  expect(getValue(db, "cred_kimi")).toBeUndefined()
  expect(await fs.readFile(authStorePath(base), "utf8")).toBe(original)
  expect(mock.calls).toHaveLength(1)
})

test("explicit V2 refresh never reads the legacy store when the SQLite file is missing", async () => {
  const base = await useIsolatedStore()
  await writeAuthStore(base, oauthFixture("legacy", Date.now() + 900_000))

  await expect(ensureFreshStoredAuth("v2")).rejects.toThrow("Kimi is not authenticated")
  await expect(ensureFreshSqliteAuth("cred_missing")).rejects.toThrow("Kimi is not authenticated")
  await expect(fs.stat(path.join(base, "opencode", "opencode.db"))).rejects.toHaveProperty("code", "ENOENT")
})
