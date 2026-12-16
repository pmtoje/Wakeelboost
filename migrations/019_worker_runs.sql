-- Last background run per source ('cron' = Vercel scheduled run, 'worker' = npm run worker), for the
-- System Health page. One row per source, updated in place (no growth).
CREATE TABLE worker_runs (
  source           text PRIMARY KEY,
  last_started_at  timestamptz NOT NULL,
  last_finished_at timestamptz,
  last_ok          boolean,
  last_error       text,
  runs             bigint NOT NULL DEFAULT 0
);
