import { isSQLWrapper } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { drizzle } from "drizzle-orm/node-postgres"
import { Pool } from "pg"
import { schema } from "./schema"

function createPool() {
  const max = Number(process.env.DATABASE_POOL_MAX ?? 10)
  if (!Number.isSafeInteger(max) || max < 1) {
    throw new Error("DATABASE_POOL_MAX must be a positive integer")
  }

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
  })
  pool.on("error", (error) => console.error("[db] idle connection error", error.message))
  return pool
}

const state = globalThis as typeof globalThis & { crmPgPool?: Pool }
const database = drizzle((state.crmPgPool ??= createPool()), { schema })

// Existing write paths build their statements before entering the transaction.
// Execute their SQL through the transaction's connection, in dependency order.
// Callers that need returned records use the typed transaction API directly.
async function batch(statements: readonly BatchItem<"pg">[]): Promise<void> {
  if (!statements.length) return
  await database.transaction(async (tx) => {
    for (const statement of statements) {
      if (!isSQLWrapper(statement)) throw new Error("Expected a PostgreSQL write statement")
      await tx.execute(statement)
    }
  })
}

export const db = Object.assign(database, { batch })
