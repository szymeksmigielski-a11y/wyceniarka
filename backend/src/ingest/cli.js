#!/usr/bin/env node
// Import danych RCN z WFS GUGiK do PostgreSQL/PostGIS.
// Uruchomienie (z katalogu backend/):  npm run ingest -- --area warszawa
// W kontenerze:                         docker compose run --rm backend npm run ingest -- --area krakow
import { pool, closePool } from '../db.js';
import { ensureSchema } from '../schema.js';
import { ALL_LAYERS, WFS_URL } from './config.js';
import { cellsInside, markCells, withoutFailed } from './grid.js';
import { makeTiles } from './tiles.js';
import { runFetch } from './fetch.js';
import { runBuild, OUTLIER_REASONS } from './build.js';
import { HELP, UsageError, parseCliArgs } from './options.js';

const ts = () => new Date().toTimeString().slice(0, 8);
const log = (msg) => console.log(`${ts()} ${msg}`);

function maskUrl(url) {
  return String(url).replace(/:\/\/([^:@/]+):[^@/]*@/, '://$1:***@');
}

async function startRun(opts) {
  const params = opts.buildOnly
    ? { mode: 'build-only' }
    : {
        mode: opts.fetchOnly ? 'fetch-only' : 'fetch+build',
        bbox: opts.bbox,
        teryt: opts.teryt,
        from: opts.from,
        to: opts.to,
        tileSize: opts.tileSize,
        concurrency: opts.concurrency,
        wfsUrl: WFS_URL,
      };
  const { rows } = await pool.query(
    'INSERT INTO ingest_runs (area, layers, params) VALUES ($1, $2, $3) RETURNING id',
    [opts.areaLabel ?? null, opts.layers ?? null, params],
  );
  return rows[0].id;
}

async function finishRun(id, { status, fetched = 0, built = 0, error = null }) {
  await pool.query(
    `UPDATE ingest_runs SET finished_at = now(), status = $2, fetched = $3, built = $4, error = $5 WHERE id = $1`,
    [id, status, fetched, built, error],
  );
}

function printBuildSummary(b) {
  log(`Zbudowano ${b.built} rekordów w transactions.`);
  if (Number(b.skipped.no_date) || Number(b.skipped.no_geom)) {
    log(`  pominięto: bez daty ${b.skipped.no_date}, bez geometrii ${b.skipped.no_geom}`);
  }
  for (const t of b.byType) {
    log(`  ${t.property_type.padEnd(8)} razem ${t.total}, poprawnych ${t.ok}, w tym z ceną za m² ${t.ok_with_ppm2}`);
  }
  if (b.byReason.length) {
    log('  Wartości odstające wg powodu (rekord może mieć kilka powodów):');
    for (const r of b.byReason) {
      log(`    ${r.property_type.padEnd(8)} ${r.reason.padEnd(15)} ${String(r.count).padStart(7)}  – ${OUTLIER_REASONS[r.reason] ?? ''}`);
    }
  }
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`Błąd: ${err.message}\nUżyj --help, aby zobaczyć dostępne opcje.`);
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    console.log(HELP.trim());
    return 0;
  }

  try {
    await ensureSchema(pool);
  } catch (err) {
    const url = process.env.DATABASE_URL || 'postgres://rcn:***@localhost:5433/rcn';
    console.error(`Błąd: nie można przygotować bazy (${maskUrl(url)}): ${err.message}`);
    return 1;
  }

  // Importy przerwane „twardo” (np. zatrzymany Docker) zostają ze statusem 'running' – porządkujemy je.
  const stale = await pool.query(
    `UPDATE ingest_runs SET status = 'error', finished_at = now(),
            error = coalesce(error, 'import przerwany (brak zakończenia w ciągu 6 h)')
      WHERE status = 'running' AND started_at < now() - interval '6 hours'`,
  );
  if (stale.rowCount) log(`Oznaczono ${stale.rowCount} przerwanych importów jako błędne.`);

  const t0 = Date.now();
  const runId = await startRun(opts);
  let interrupted = false;
  const onSignal = async () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.error('\nPrzerwano – zapisuję stan importu…');
    await finishRun(runId, { status: 'error', error: 'przerwano przez użytkownika' }).catch(() => {});
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let fetchedTotal = 0;
  let built = 0;
  let fetchedArea = null;
  let failedTiles = [];
  const problems = [];
  try {
    log(`Import #${runId}`);
    if (!opts.buildOnly) {
      const tiles = makeTiles(opts.bbox, opts.tileSize).length;
      const b = opts.bbox;
      log(
        `Obszar: ${opts.areaLabel} | N ${b.minN}–${b.maxN}, E ${b.minE}–${b.maxE} (EPSG:2180)` +
          ` | TERYT: ${opts.teryt ?? 'bez filtra'} | od ${opts.from}${opts.to ? ` do ${opts.to}` : ''}` +
          ` | warstwy: ${opts.layers.join(',')} | kafli: ${tiles}`,
      );
      const { rows: [{ before }] } = await pool.query('SELECT clock_timestamp() AS before');
      const r = await runFetch({
        db: pool,
        bbox: opts.bbox,
        teryt: opts.teryt,
        from: opts.from,
        to: opts.to,
        layers: opts.layers,
        tileSize: opts.tileSize,
        concurrency: opts.concurrency,
        log,
      });
      failedTiles = r.failedTiles;
      fetchedArea = { rects: r.okTiles, layers: opts.layers, from: opts.from, to: opts.to, teryt: opts.teryt, before };
      fetchedTotal = Object.values(r.fetched).reduce((a, x) => a + x, 0);
      log(
        `Pobrano ${fetchedTotal} obiektów: ` +
          Object.entries(r.fetched)
            .map(([l, c]) => `${l} ${c}`)
            .join(', ') +
          ` (${((Date.now() - t0) / 1000).toFixed(0)} s)`,
      );
      if (r.failures.length) {
        problems.push(`${r.failures.length} kafli nie udało się pobrać`);
        log(`UWAGA: ${r.failures.length} kafli nie udało się pobrać (uruchom import ponownie – zapis jest idempotentny):`);
        for (const f of r.failures.slice(0, 20)) log(`  ${f.layer} N ${f.tile.minN}–${f.tile.maxN}, E ${f.tile.minE}–${f.tile.maxE}: ${f.error}`);
      }
    }
    if (!opts.fetchOnly) {
      log('Przebudowa tabeli transactions z rcn_raw…');
      const b = await runBuild(pool, { log, fetched: fetchedArea });
      built = b.built;
      printBuildSummary(b);
      // Kwadraty oznaczamy jako pobrane tylko po imporcie bez zawężeń – inaczej byłyby niekompletne.
      if (fetchedArea && !opts.teryt && !opts.to && opts.layers.length === ALL_LAYERS.length) {
        const cells = withoutFailed(cellsInside(opts.bbox), failedTiles);
        await markCells(pool, cells, { from: opts.from, fetchedAt: fetchedArea.before });
        log(`Oznaczono jako pobrane: ${cells.length} kwadratów 1 × 1 km.`);
      }
    }
    const status = problems.length ? 'error' : 'ok';
    await finishRun(runId, { status, fetched: fetchedTotal, built, error: problems.join('; ') || null });
    log(`Koniec importu #${runId}: ${status === 'ok' ? 'OK' : 'z błędami'} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    return status === 'ok' ? 0 : 1;
  } catch (err) {
    console.error(`${ts()} Błąd importu: ${err.stack || err.message}`);
    await finishRun(runId, { status: 'error', fetched: fetchedTotal, built, error: String(err.message).slice(0, 2000) }).catch(
      () => {},
    );
    return 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

main()
  .then(async (code) => {
    await closePool().catch(() => {});
    process.exitCode = code;
  })
  .catch(async (err) => {
    console.error(err);
    await closePool().catch(() => {});
    process.exitCode = 1;
  });
