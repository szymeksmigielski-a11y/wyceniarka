// Dane na żądanie: sprawdza, które kwadraty obszaru są już w bazie, a brakujące pobiera z WFS w tle.
//
// Zadania wykonują się po kolei (jeden obszar naraz), żeby nie zasypywać usługi GUGiK zapytaniami.
// Zadanie przed startem ponownie sprawdza swoje kwadraty, więc obszar pobrany przed chwilą przez kogoś
// innego nie jest pobierany drugi raz. Kolejka jest w pamięci procesu – po restarcie API frontend prosi od nowa.
import { randomUUID } from 'node:crypto';
import { pool as defaultPool } from '../db.js';
import { ALL_LAYERS, MAX_AGE_DAYS, WFS_URL, defaultFromDate } from '../ingest/config.js';
import { runBuild } from '../ingest/build.js';
import { runFetch } from '../ingest/fetch.js';
import { cellKey, cellState, findCells, loadCells, markCells, mergeCells, withoutFailed } from '../ingest/grid.js';
import { HttpError } from './errors.js';
import { isoUtc } from './format.js';

const DAY_MS = 86_400_000;
const JOB_TTL_MS = 10 * 60_000; // jak długo pamiętamy zakończone zadanie
const REFRESH_PAUSE_MS = 10 * 60_000; // po nieudanym odświeżeniu nie ponawiamy go przy każdym zapytaniu
const FETCH_SHARE = 0.9; // część paska postępu przypadająca na pobieranie (reszta: przeliczanie)

const FAILED = 'Nie udało się pobrać danych z usługi GUGiK. Spróbuj ponownie za kilka minut.';
const FAILED_PARTLY = 'Części danych nie udało się pobrać z usługi GUGiK – wynik może być niepełny.';

async function hasTransactions(db, shape) {
  const [where, values] = shape.bbox
    ? ['geom && ST_MakeEnvelope($1, $2, $3, $4, 4326)', shape.bbox]
    : ['ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)', [shape.lon, shape.lat, shape.radius]];
  const { rows } = await db.query(`SELECT EXISTS (SELECT 1 FROM transactions WHERE ${where}) AS found`, values);
  return rows[0].found;
}

export function createAreaService({
  pool = defaultPool,
  wfsUrl = WFS_URL,
  maxAgeDays = MAX_AGE_DAYS,
  maxQueue = 10,
  // ktoś czeka przed ekranem – krótsze limity niż w imporcie z linii poleceń
  http = { timeoutMs: 30_000, retries: 2, baseDelayMs: 500 },
  logger = console,
} = {}) {
  const jobs = new Map(); // id -> zadanie (oczekujące, trwające i niedawno zakończone)
  const queue = [];
  let running = null;
  let refreshPausedUntil = 0;

  const stateOptions = () => ({ from: defaultFromDate(), maxAgeMs: maxAgeDays * DAY_MS });

  function dto(job) {
    return {
      id: job.id,
      status: job.status,
      progress: Math.round(job.progress * 100) / 100,
      fetched: job.fetched,
      error: job.error,
    };
  }

  function enqueue(cells, kind) {
    const keys = cells.map(cellKey);
    // te same kwadraty już czekają albo się pobierają -> to samo zadanie
    for (const job of [running, ...queue]) {
      if (job && keys.every((k) => job.keys.has(k))) {
        if (kind === 'missing') job.kind = 'missing';
        return job;
      }
    }
    if (queue.length >= maxQueue) {
      if (kind === 'refresh') return null;
      throw new HttpError(503, 'Trwa już pobieranie danych dla wielu obszarów. Spróbuj ponownie za chwilę.');
    }
    const job = { id: randomUUID(), kind, cells, keys: new Set(keys), status: 'queued', progress: 0, fetched: 0, error: null };
    jobs.set(job.id, job);
    queue.push(job);
    startNext();
    return job;
  }

  function startNext() {
    if (running || queue.length === 0) return;
    // najpierw obszary, na które ktoś czeka, potem odświeżanie w tle
    const i = Math.max(0, queue.findIndex((j) => j.kind === 'missing'));
    const [job] = queue.splice(i, 1);
    running = job;
    job.status = 'running';
    runJob(job)
      .catch((err) => {
        logger.error(`[obszar ${job.id}] ${err?.stack ?? err}`);
        job.error = 'Nie udało się przygotować danych dla tego obszaru. Spróbuj ponownie za chwilę.';
      })
      .finally(() => {
        job.status = job.error ? 'error' : 'done';
        job.progress = 1;
        if (job.error && job.kind === 'refresh') refreshPausedUntil = Date.now() + REFRESH_PAUSE_MS;
        setTimeout(() => jobs.delete(job.id), JOB_TTL_MS).unref();
        running = null;
        startNext();
      });
  }

  async function runJob(job) {
    const { from, maxAgeMs } = stateOptions();
    const cells = (await loadCells(pool, job.cells)).filter((c) => cellState(c, { from, maxAgeMs }) !== 'fresh');
    if (cells.length === 0) return;

    const rects = mergeCells(cells);
    const { rows: [run] } = await pool.query(
      `INSERT INTO ingest_runs (area, layers, params) VALUES ($1, $2, $3) RETURNING id, clock_timestamp() AS before`,
      [`mapa: ${cells.length} km²`, ALL_LAYERS, { mode: 'on-demand', kind: job.kind, from, rects }],
    );
    const finish = (status, built, error) => pool.query(
      'UPDATE ingest_runs SET finished_at = now(), status = $2, fetched = $3, built = $4, error = $5 WHERE id = $1',
      [run.id, status, job.fetched, built, error],
    );

    try {
      const result = await runFetch({
        db: pool,
        tiles: rects,
        from,
        layers: ALL_LAYERS,
        baseUrl: wfsUrl,
        http,
        giveUpAfter: 3,
        onProgress: ({ done, total, fetched }) => {
          job.fetched = fetched;
          job.progress = Math.max(job.progress, (done / total) * FETCH_SHARE); // podział kafla zwiększa total
        },
        log: (msg) => {
          if (/!|BŁĄD/.test(msg)) logger.error(`[obszar ${job.id}] ${msg.trim()}`);
        },
      });

      let built = 0;
      if (result.okTiles.length) {
        ({ built } = await runBuild(pool, {
          scoped: true,
          fetched: { rects: result.okTiles, layers: ALL_LAYERS, from, before: run.before },
        }));
        await markCells(pool, withoutFailed(cells, result.failedTiles), { from, fetchedAt: run.before });
      }
      if (result.failures.length) {
        job.error = result.okTiles.length ? FAILED_PARTLY : FAILED;
        await finish('error', built, result.failures[0].error.slice(0, 2000));
      } else {
        await finish('ok', built, null);
      }
    } catch (err) {
      await finish('error', 0, String(err.message).slice(0, 2000)).catch(() => {});
      throw err;
    }
  }

  /**
   * Dba o to, żeby obszar był w bazie.
   * status 'ready' – można liczyć; 'fetching' – trzeba poczekać na zadanie `job`.
   * `refresh` – zadanie odświeżające w tle dane starsze niż maxAgeDays (nie trzeba na nie czekać).
   */
  async function ensure(shape) {
    const opts = stateOptions();
    const cells = await findCells(pool, shape);
    const missing = cells.filter((c) => cellState(c, opts) === 'missing');
    const stale = cells.filter((c) => cellState(c, opts) === 'stale');

    const job = missing.length ? enqueue(missing, 'missing') : null;
    const refresh = stale.length && Date.now() >= refreshPausedUntil ? enqueue(stale, 'refresh') : null;
    const oldest = cells
      .map((c) => c.fetched_at)
      .filter(Boolean)
      .reduce((a, b) => (a && a < b ? a : b), null);

    return {
      status: job ? 'fetching' : 'ready',
      tiles: { total: cells.length, missing: missing.length, stale: stale.length },
      oldest_fetched_at: isoUtc(oldest),
      // czy w tym miejscu jest w bazie cokolwiek (dowolny typ i data); null = jeszcze nie wiadomo
      has_transactions: job ? null : await hasTransactions(pool, shape),
      job: job ? dto(job) : null,
      refresh: refresh ? dto(refresh) : null,
    };
  }

  function getJob(id) {
    const job = jobs.get(id);
    return job ? dto(job) : null;
  }

  /** Po starcie API: importy przerwane zatrzymaniem poprzedniego procesu oznaczamy jako błędne. */
  async function recover() {
    await pool.query(
      `UPDATE ingest_runs SET status = 'error', finished_at = now(), error = 'przerwano (restart API)'
       WHERE status = 'running' AND params->>'mode' = 'on-demand'`,
    );
  }

  return { ensure, getJob, recover };
}
