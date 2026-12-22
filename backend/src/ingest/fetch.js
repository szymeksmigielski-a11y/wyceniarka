// Krok „fetch”: pobranie obiektów z WFS (kafel × warstwa) i zapis (upsert) do rcn_raw.
import { DEFAULTS, LAYER_PROPERTY_KINDS, WFS_URL } from './config.js';
import { buildFilter, fetchHits, fetchAllPages } from './wfs.js';
import { makeTiles, splitTile, tileLabel } from './tiles.js';

const UPSERT_SQL = `
  INSERT INTO rcn_raw (layer, gid, teryt, props, geom, fetched_at)
  SELECT u.layer, u.gid, u.teryt, u.props,
         CASE WHEN u.wkt IS NULL THEN NULL ELSE ST_GeomFromText(u.wkt, 2180) END,
         now()
  FROM unnest($1::text[], $2::bigint[], $3::text[], $4::jsonb[], $5::text[]) AS u(layer, gid, teryt, props, wkt)
  ON CONFLICT (layer, gid) DO UPDATE
     SET teryt = EXCLUDED.teryt, props = EXCLUDED.props, geom = EXCLUDED.geom, fetched_at = EXCLUDED.fetched_at`;

/**
 * Zapisuje obiekty do rcn_raw (upsert po (layer, gid)), partiami.
 * Wiersze sortujemy po gid – równoległe upserty blokują wiersze w tej samej kolejności (bez zakleszczeń).
 * Gdy partia nie przejdzie przez błąd geometrii, zapisujemy ją wiersz po wierszu, a wiersze
 * z niepoprawną geometrią – z geom = NULL.
 */
export async function upsertFeatures(db, features, { batchSize = DEFAULTS.dbBatchSize, log } = {}) {
  const byKey = new Map();
  for (const f of features) {
    if (f.gid === null || f.gid === undefined || !Number.isSafeInteger(f.gid)) continue;
    byKey.set(`${f.layer}:${f.gid}`, f);
  }
  const rows = [...byKey.values()].sort((a, b) => (a.layer < b.layer ? -1 : a.layer > b.layer ? 1 : a.gid - b.gid));
  let written = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    try {
      await upsertBatch(db, batch);
    } catch (err) {
      if (err.code === '40P01') {
        await upsertBatch(db, batch); // zakleszczenie – jedna ponowna próba
      } else {
        log?.(`  ! błąd zapisu partii (${err.message}) – zapis pojedynczo`);
        for (const row of batch) {
          try {
            await upsertBatch(db, [row]);
          } catch (e) {
            log?.(`  ! ${row.layer}:${row.gid}: ${e.message} – zapis bez geometrii`);
            await upsertBatch(db, [{ ...row, wkt: null }]);
          }
        }
      }
    }
    written += batch.length;
  }
  return written;
}

function upsertBatch(db, batch) {
  return db.query(UPSERT_SQL, [
    batch.map((f) => f.layer),
    batch.map((f) => f.gid),
    batch.map((f) => f.teryt),
    batch.map((f) => JSON.stringify(f.props)),
    batch.map((f) => f.wkt),
  ]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Pobiera wszystkie warstwy dla obszaru.
 *
 * @param {object} o
 * @param {import('pg').Pool} o.db
 * @param {{minN,minE,maxN,maxE}} o.bbox   obszar w EPSG:2180
 * @param {string|null} o.teryt            filtr TERYT (null = bez filtra)
 * @param {string} o.from                  DOK_DATA >= from
 * @param {string} [o.to]                  DOK_DATA <= to
 * @param {string[]} o.layers
 * @param {number} [o.tileSize]
 * @param {number} [o.concurrency]
 * @param {object[]} [o.tiles]             gotowe prostokąty zamiast podziału `bbox` na kafle
 * @param {object} [o.http]                opcje fetchText (timeoutMs, retries, baseDelayMs)
 * @param {number} [o.giveUpAfter]         przerwij, gdy tyle pierwszych zadań się nie uda i żadne się nie powiedzie
 * @param {(p: {done: number, total: number, fetched: number}) => void} [o.onProgress]
 * @param {(msg: string) => void} [o.log]
 * @returns {Promise<{ fetched: Record<string, number>, hits: Record<string, number>, failures: object[],
 *   tiles: number, okTiles: object[], failedTiles: object[] }>} okTiles – prostokąty pobrane w całości (wszystkie warstwy)
 */
export async function runFetch({
  db,
  bbox,
  teryt = null,
  from,
  to,
  layers,
  tileSize = DEFAULTS.tileSize,
  concurrency = DEFAULTS.concurrency,
  pageSize = DEFAULTS.pageSize,
  maxHitsPerTile = DEFAULTS.maxHitsPerTile,
  minTileSize = DEFAULTS.minTileSize,
  baseUrl = WFS_URL,
  tiles: givenTiles = null,
  http = {},
  giveUpAfter = Infinity,
  onProgress = () => {},
  log = () => {},
}) {
  const tiles = givenTiles ?? makeTiles(bbox, tileSize);
  const fetched = Object.fromEntries(layers.map((l) => [l, 0]));
  const hits = Object.fromEntries(layers.map((l) => [l, 0]));
  const failures = [];
  const queue = [];
  for (const layer of layers) for (const tile of tiles) queue.push({ layer, tile, root: tile, depth: 0 });
  let total = queue.length;
  let done = 0;
  let inFlight = 0;
  const t0 = Date.now();
  const httpOpts = { ...http, baseUrl, log };
  let succeeded = 0;
  const report = () => onProgress({ done, total, fetched: Object.values(fetched).reduce((a, x) => a + x, 0) });

  log(`Pobieranie: ${tiles.length} kafli × ${layers.length} warstw (${givenTiles ? '' : `kafel ${tileSize} m, `}równolegle ${concurrency})`);

  async function runTask({ layer, tile, root, depth }) {
    const filter = buildFilter({ bbox: tile, from, to, teryt, propertyKinds: LAYER_PROPERTY_KINDS[layer] });
    const n = await fetchHits({ layer, filter, ...httpOpts });
    const side = Math.min(tile.maxN - tile.minN, tile.maxE - tile.minE);
    if (n > maxHitsPerTile && side / 2 >= minTileSize) {
      // za dużo obiektów – dzielimy kafel na 4 (mniejsze offsety = szybsze i pewniejsze strony)
      const parts = splitTile(tile).map((t) => ({ layer, tile: t, root, depth: depth + 1 }));
      queue.unshift(...parts);
      total += parts.length;
      return { split: true, n };
    }
    if (n === 0) return { n, received: 0 };
    let received = 0;
    await fetchAllPages({
      layer,
      filter,
      total: n,
      pageSize,
      ...httpOpts,
      onPage: async (features) => {
        const bad = features.filter((f) => f.geomError);
        for (const f of bad) log(`  ! ${layer}:${f.gid}: niepoprawna geometria (${f.geomError}) – zapis bez geometrii`);
        await upsertFeatures(db, features, { log });
        received += features.length;
        fetched[layer] += features.length;
      },
    });
    hits[layer] += n;
    // niepełny kafel nie może uchodzić za pobrany – przebudowa usunęłaby z bazy brakujące obiekty
    if (received < n) throw new Error(`serwer zgłosił ${n} obiektów, odebrano ${received}`);
    return { n, received };
  }

  async function worker() {
    for (;;) {
      const task = queue.shift();
      if (!task) {
        if (inFlight === 0) return;
        await sleep(100); // inne zadanie może jeszcze dołożyć pod-kafle
        continue;
      }
      inFlight++;
      try {
        const r = await runTask(task);
        done++;
        succeeded++;
        if (r.split) {
          log(`[${task.layer}] ${tileLabel(task.tile)}: ${r.n} obiektów – dzielę kafel na 4`);
        } else if (r.n > 0) {
          const pct = ((done / total) * 100).toFixed(0);
          const sec = ((Date.now() - t0) / 1000).toFixed(0);
          log(
            `[${task.layer}] ${done}/${total} (${pct}%) ${tileLabel(task.tile)}: ${r.received} obiektów` +
              ` | razem ${task.layer}: ${fetched[task.layer]} | ${sec} s`,
          );
        }
      } catch (err) {
        done++;
        failures.push({ layer: task.layer, tile: task.tile, root: task.root, error: err.message });
        log(`[${task.layer}] BŁĄD ${tileLabel(task.tile)}: ${err.message}`);
        if (succeeded === 0 && failures.length >= giveUpAfter) {
          // usługa nie odpowiada – nie ma sensu odpytywać jej o resztę obszaru
          for (const t of queue.splice(0)) failures.push({ layer: t.layer, tile: t.tile, root: t.root, error: 'pominięto' });
        }
      } finally {
        inFlight--;
        report();
      }
    }
  }

  const workers = Array.from({ length: Math.max(1, concurrency) }, () => worker());
  await Promise.all(workers);
  const failedTiles = [...new Set(failures.map((f) => f.root))];
  const okTiles = tiles.filter((t) => !failedTiles.includes(t));
  return { fetched, hits, failures, tiles: total, okTiles, failedTiles };
}
