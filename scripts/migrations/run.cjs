const { Pool } = require("pg")
const { drizzle } = require("drizzle-orm/node-postgres")
const { migrate } = require("drizzle-orm/node-postgres/migrator")

async function run() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
  try {
    await migrate(drizzle(pool), { migrationsFolder: "/app/migrations" })
  } finally {
    await pool.end()
  }
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
