import { Pool } from 'pg';
import { config } from '../config';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS marbles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  base_probability NUMERIC(6,5) NOT NULL DEFAULT 0.125,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS races (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status TEXT NOT NULL DEFAULT 'IDLE',
  num_lanes INT NOT NULL,
  house_edge NUMERIC(5,4) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  finishing_order INT[]
);

CREATE TABLE IF NOT EXISTS race_marbles (
  race_id UUID NOT NULL REFERENCES races(id) ON DELETE CASCADE,
  lane INT NOT NULL,
  marble_id UUID NOT NULL REFERENCES marbles(id),
  base_probability NUMERIC(6,5) NOT NULL,
  PRIMARY KEY (race_id, lane)
);

CREATE TABLE IF NOT EXISTS sensor_events (
  id BIGSERIAL PRIMARY KEY,
  race_id UUID NOT NULL REFERENCES races(id) ON DELETE CASCADE,
  sensor TEXT NOT NULL,
  lane INT NOT NULL,
  timestamp_ms BIGINT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sensor_events_race ON sensor_events(race_id);

CREATE TABLE IF NOT EXISTS bets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  race_id UUID NOT NULL REFERENCES races(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  selection JSONB NOT NULL,
  stake BIGINT NOT NULL,
  decimal_odds NUMERIC(10,4) NOT NULL,
  potential_payout BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_bets_race ON bets(race_id);
CREATE INDEX IF NOT EXISTS idx_bets_user ON bets(user_id);

-- Ledger: every money movement
CREATE TABLE IF NOT EXISTS ledger (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  bet_id UUID REFERENCES bets(id),
  kind TEXT NOT NULL,         -- 'STAKE' | 'PAYOUT' | 'REFUND' | 'ADJUSTMENT'
  amount BIGINT NOT NULL,     -- signed, minor units
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id);

-- Per-marble RGB calibration captured by pointing a sensor at a known marble
CREATE TABLE IF NOT EXISTS color_fingerprints (
  marble_id UUID PRIMARY KEY REFERENCES marbles(id) ON DELETE CASCADE,
  r NUMERIC(6,2) NOT NULL,
  g NUMERIC(6,2) NOT NULL,
  b NUMERIC(6,2) NOT NULL,
  clear_val NUMERIC(6,2) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Per-race operator-set lines for totals markets (race_time over/under, margin over/under)
CREATE TABLE IF NOT EXISTS totals_lines (
  race_id UUID NOT NULL REFERENCES races(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,             -- 'race_time' | 'margin'
  threshold_ms INT NOT NULL,
  over_decimal_odds NUMERIC(10,4) NOT NULL,
  under_decimal_odds NUMERIC(10,4) NOT NULL,
  set_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (race_id, kind)
);

-- Per-race recorded measurements (computed from sensor events on settle)
CREATE TABLE IF NOT EXISTS race_measurements (
  race_id UUID PRIMARY KEY REFERENCES races(id) ON DELETE CASCADE,
  race_time_ms INT,                -- ms from gate drop to first finisher crossing line
  margin_ms INT,                   -- ms between 1st and 2nd finisher
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Commands issued to physical hardware (gate, elevator, door)
CREATE TABLE IF NOT EXISTS hardware_commands (
  id BIGSERIAL PRIMARY KEY,
  race_id UUID REFERENCES races(id) ON DELETE CASCADE,
  command TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_hardware_pending ON hardware_commands(status) WHERE status = 'PENDING';

-- ===== Phase 1 additions (safe to re-run) =====
ALTER TABLE races ADD COLUMN IF NOT EXISTS race_number BIGSERIAL;
ALTER TABLE races ADD COLUMN IF NOT EXISTS void_reason TEXT;
ALTER TABLE races ADD COLUMN IF NOT EXISTS result_source TEXT;   -- 'SENSOR' | 'MANUAL'
ALTER TABLE color_fingerprints ADD COLUMN IF NOT EXISTS c INTEGER NOT NULL DEFAULT 0;

-- Survives restarts (was an in-memory variable)
CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ===== Phase 2: finish passes (one row per marble crossing; raw readings kept for audit) =====
CREATE TABLE IF NOT EXISTS finish_passes (
  id BIGSERIAL PRIMARY KEY,
  race_id UUID NOT NULL REFERENCES races(id) ON DELETE CASCADE,
  timestamp_ms BIGINT NOT NULL,          -- device clock at the moment the marble arrived
  readings JSONB NOT NULL,               -- [{sensor,r,g,b,c,saturated,gain,atimeMs}]
  provisional_lane INT,                  -- best single-pass guess (live display only)
  final_lane INT,                        -- set when the whole race is resolved
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_finish_passes_race ON finish_passes(race_id);
ALTER TABLE finish_passes ADD COLUMN IF NOT EXISTS device_pass_id TEXT;   -- firmware retry dedupe
CREATE UNIQUE INDEX IF NOT EXISTS uq_finish_pass_device ON finish_passes(race_id, device_pass_id) WHERE device_pass_id IS NOT NULL;
ALTER TABLE races ADD COLUMN IF NOT EXISTS review_reason TEXT;
ALTER TABLE races ADD COLUMN IF NOT EXISTS resolution JSONB;   -- classifier margin / distance, for audit

-- A ledger row per bet per kind, at most once: makes double-payout impossible at the DB level
DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_bet_kind ON ledger(bet_id, kind) WHERE bet_id IS NOT NULL;
EXCEPTION WHEN unique_violation THEN
  RAISE WARNING 'Existing duplicate ledger rows found (past double payouts). Unique guard NOT installed. Run: SELECT bet_id, kind, COUNT(*) FROM ledger GROUP BY 1,2 HAVING COUNT(*) > 1;';
END $$;
`;

export async function migrate() {
  const pool = new Pool({ connectionString: config.databaseUrl });
  try {
    await pool.query(SCHEMA);
    console.log('Migrations applied');
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  migrate().catch(err => { console.error(err); process.exit(1); });
}
