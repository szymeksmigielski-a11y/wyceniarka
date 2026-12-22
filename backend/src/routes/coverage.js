// GET /api/coverage – jakie dane są w bazie.
import { Router } from 'express';
import { query } from '../db.js';
import { isoUtc } from '../lib/format.js';
import { PROPERTY_TYPES } from '../lib/params.js';

// zaokrąglenie bbox na zewnątrz do 4 miejsc (ok. 10 m); epsilon chroni przed błędem binarnym (20.9 * 1e4)
const floor4 = (v) => Math.floor(v * 1e4 + 1e-6) / 1e4;
const ceil4 = (v) => Math.ceil(v * 1e4 - 1e-6) / 1e4;

export async function getCoverage() {
  // jeden przebieg po tabeli: liczności, zakres dat i zasięg przestrzenny per typ
  const [byTypeRes, ingestRes] = await Promise.all([
    query(`
      SELECT property_type AS type, count(*) AS count,
             min(transaction_date) AS min_date, max(transaction_date) AS max_date,
             min(ST_X(geom)) AS min_lon, min(ST_Y(geom)) AS min_lat,
             max(ST_X(geom)) AS max_lon, max(ST_Y(geom)) AS max_lat
      FROM transactions
      WHERE is_outlier = false
      GROUP BY property_type`),
    query(`SELECT max(finished_at) AS last_ingest FROM ingest_runs WHERE status = 'ok'`),
  ]);

  const rows = [...byTypeRes.rows].sort(
    (a, b) => PROPERTY_TYPES.indexOf(a.type) - PROPERTY_TYPES.indexOf(b.type),
  );
  const total = rows.reduce((s, r) => s + Number(r.count), 0);
  const bbox = rows.length === 0
    ? null
    : [
      floor4(Math.min(...rows.map((r) => r.min_lon))),
      floor4(Math.min(...rows.map((r) => r.min_lat))),
      ceil4(Math.max(...rows.map((r) => r.max_lon))),
      ceil4(Math.max(...rows.map((r) => r.max_lat))),
    ];

  return {
    total,
    by_type: rows.map((r) => ({
      type: r.type,
      count: Number(r.count),
      min_date: r.min_date,
      max_date: r.max_date,
    })),
    bbox,
    last_ingest: isoUtc(ingestRes.rows[0]?.last_ingest ?? null),
  };
}

export function coverageRouter() {
  const router = Router();
  router.get('/coverage', async (req, res) => {
    res.json(await getCoverage());
  });
  return router;
}
