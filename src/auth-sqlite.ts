import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isOAuthAuth, type OAuthAuth } from "./auth-store.ts"
import { KIMI_OAUTH_METHOD_ID, PROVIDER_ID } from "./constants.ts"

type StoredOAuth = { id: string; auth: OAuthAuth }
type CredentialRow = { id: string; value: string }

function decodeCredential(row: CredentialRow): StoredOAuth | undefined {
  let value: unknown
  try {
    value = JSON.parse(row.value)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new Error("Kimi OAuth credential contains invalid JSON")
  }
  if (!isOAuthAuth(value) || !("methodID" in value) || value.methodID !== KIMI_OAUTH_METHOD_ID) return
  const { type, access, refresh, expires } = value
  return { id: row.id, auth: { type, access, refresh, expires } }
}

function withDatabase<T>(file: string, readonly: boolean, work: (db: Database) => T): T {
  const db = new Database(file, { create: false, readonly, strict: true })
  try {
    db.run("PRAGMA busy_timeout = 5000")
    return work(db)
  } finally {
    db.close()
  }
}

export async function openSqliteCredentialStore() {
  const configured = process.env.OPENCODE_DB ?? "opencode.db"
  if (configured === ":memory:") throw new Error("Kimi OAuth refresh requires a file-backed OpenCode credential store")
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  const file = await realpath(path.resolve(dataHome, "opencode", configured)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!file) return

  const hasCredentialTable = withDatabase(file, true, (db) =>
    db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'credential'").get(),
  )
  if (!hasCredentialTable) return

  return {
    lockPath(id: string) {
      const account = createHash("sha256").update(id).digest("hex")
      return `${file}.${PROVIDER_ID}.${account}.refresh.lock`
    },
    read(id?: string): StoredOAuth | undefined {
      return withDatabase(file, true, (db) => {
        // Match Integration.connection.active, including imported rows with a NULL active flag.
        const row = id === undefined
          ? db.query<CredentialRow, [string]>(`
              SELECT id, value FROM credential WHERE integration_id = ?
              ORDER BY active DESC, time_created DESC, id DESC LIMIT 1
            `).get(PROVIDER_ID)
          : db.query<CredentialRow, [string, string]>(`
              SELECT id, value FROM credential WHERE integration_id = ? AND id = ?
            `).get(PROVIDER_ID, id)
        return row ? decodeCredential(row) : undefined
      })
    },
    rotate(id: string, previous: OAuthAuth, next: OAuthAuth): boolean {
      return withDatabase(file, false, (db) => {
        // Preserve account settings and refuse to overwrite a replaced or removed token chain.
        const result = db.query(`
          UPDATE credential
          SET value = json_set(value, '$.access', $access, '$.refresh', $refresh, '$.expires', $expires),
              time_updated = $now
          WHERE id = $id AND integration_id = $integration
            AND json_extract(value, '$.type') = 'oauth'
            AND json_extract(value, '$.methodID') = $method
            AND json_extract(value, '$.access') = $previousAccess
            AND json_extract(value, '$.refresh') = $previousRefresh
            AND json_extract(value, '$.expires') = $previousExpiry
        `).run({
          access: next.access,
          refresh: next.refresh,
          expires: next.expires,
          now: Date.now(),
          id,
          integration: PROVIDER_ID,
          method: KIMI_OAUTH_METHOD_ID,
          previousAccess: previous.access,
          previousRefresh: previous.refresh,
          previousExpiry: previous.expires,
        })
        return result.changes === 1
      })
    },
  }
}
