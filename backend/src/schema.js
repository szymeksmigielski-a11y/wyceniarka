// Uzupełnienia schematu wykonywane przy starcie API i importu (idempotentne).
//
// Skrypty z db/init/ działają tylko na pustym wolumenie, więc zmiany schematu, które mają trafić
// także do istniejącej bazy, dopisujemy tutaj.
import { pool as defaultPool } from './db.js';

const SCHEMA_LOCK = 7_420_013;

/**
 * Klucz aktu (powiat + numer + data) – wyrażenie indeksu na rcn_raw. Przebudowa fragmentu danych musi
 * objąć całe akty, bo cena nieruchomości zależy od tego, ile ich jest w akcie.
 * @param {string} r alias tabeli rcn_raw
 */
export const deedHashSql = (r) =>
  `md5(coalesce(btrim(${r}teryt), '') || '|' || coalesce(btrim(${r}props->>'DOK_OZNACZENIE'), '') || '|' || ` +
  `coalesce(btrim(${r}props->>'DOK_DATA'), ''))`;

const DDL = `
-- Ewidencja pobranych kwadratów siatki 1 × 1 km (EPSG:2180): tn = floor(northing / 1000), te = floor(easting / 1000).
-- Wiersz oznacza: „wszystkie warstwy WFS dla tego kwadratu, od from_date, pobrano w chwili fetched_at”.
-- Brak wiersza = nie wiemy, co tam jest (to nie to samo co „brak transakcji”).
CREATE TABLE IF NOT EXISTS wfs_tiles (
  tn         integer     NOT NULL,
  te         integer     NOT NULL,
  from_date  date        NOT NULL,
  fetched_at timestamptz NOT NULL,
  PRIMARY KEY (tn, te)
);
CREATE INDEX IF NOT EXISTS rcn_raw_deed_idx ON rcn_raw (${deedHashSql('')});
`;

export async function ensureSchema(pool = defaultPool) {
  // CREATE INDEX blokuje tabelę nawet wtedy, gdy indeks już jest – bez potrzeby nie czekamy na trwający import
  const { rows } = await pool.query(
    "SELECT to_regclass('wfs_tiles') IS NOT NULL AND to_regclass('rcn_raw_deed_idx') IS NOT NULL AS ready",
  );
  if (rows[0].ready) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // API i import mogą wystartować jednocześnie
    await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK]);
    await client.query(DDL);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
