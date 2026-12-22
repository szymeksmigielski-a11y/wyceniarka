// Wspólna pula połączeń do PostgreSQL – używana przez API i import.
import pg from 'pg';

// numeric -> number (ceny i powierzchnie mieszczą się bezpiecznie w double)
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => (v === null ? null : Number(v)));
// int8 (count(*), bigserial) -> number
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => (v === null ? null : Number(v)));
// date -> 'YYYY-MM-DD' (bez przesunięć strefy czasowej)
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

const connectionString =
  process.env.DATABASE_URL || 'postgres://rcn:rcn_dev_password@localhost:5433/rcn';

export const pool = new pg.Pool({ connectionString, max: 10 });

export function query(text, params) {
  return pool.query(text, params);
}

export async function closePool() {
  await pool.end();
}
