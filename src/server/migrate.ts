import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

/** Apply SQL migrations in /migrations in lexical order, each in its own transaction. */
export async function migrate(databaseUrl: string, opts: { reset?: boolean; log?: boolean } = {}) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    if (opts.reset) {
      await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    }
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const dir = path.resolve(process.cwd(), "migrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(path.join(dir, f), "utf8"));
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
        await client.query("COMMIT");
        if (opts.log) console.log(`applied ${f}`);
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
      }
    }
    // Supabase exposes the public schema through PostgREST. Every table must have RLS
    // enabled so anon/authenticated keys cannot read or write it directly.
    const unprotected = await client.query<{ relname: string }>(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity`,
    );
    for (const { relname } of unprotected.rows) {
      await client.query(`ALTER TABLE public.${client.escapeIdentifier(relname)} ENABLE ROW LEVEL SECURITY`);
    }
  } finally {
    await client.end();
  }
}
