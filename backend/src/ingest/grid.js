// Stała siatka kwadratów 1 × 1 km (EPSG:2180), według której pamiętamy, co już pobrano z WFS.
// Kwadrat = { tn, te }: tn = floor(northing / 1000), te = floor(easting / 1000).
import { GRID_SIZE } from './config.js';

export const cellKey = (c) => `${c.tn}:${c.te}`;

export const cellRect = (c) => ({
  minN: c.tn * GRID_SIZE,
  minE: c.te * GRID_SIZE,
  maxN: (c.tn + 1) * GRID_SIZE,
  maxE: (c.te + 1) * GRID_SIZE,
});

const overlaps = (a, b) => a.minN < b.maxN && a.maxN > b.minN && a.minE < b.maxE && a.maxE > b.minE;

/** Kwadraty leżące w całości w prostokącie. */
export function cellsInside(bbox) {
  const cells = [];
  for (let tn = Math.ceil(bbox.minN / GRID_SIZE); (tn + 1) * GRID_SIZE <= bbox.maxN; tn++) {
    for (let te = Math.ceil(bbox.minE / GRID_SIZE); (te + 1) * GRID_SIZE <= bbox.maxE; te++) cells.push({ tn, te });
  }
  return cells;
}

/** Kwadraty, których nie dotyka żaden z nieudanych prostokątów. */
export function withoutFailed(cells, failedRects) {
  return cells.filter((c) => !failedRects.some((r) => overlaps(cellRect(c), r)));
}

/**
 * Łączy kwadraty w prostokąty o boku do `maxSide` kwadratów (mniej zapytań do WFS).
 * Prostokąty pokrywają dokładnie podane kwadraty, bez nakładek.
 */
export function mergeCells(cells, maxSide = 2) {
  const left = new Map(cells.map((c) => [cellKey(c), c]));
  const sorted = [...left.values()].sort((a, b) => a.tn - b.tn || a.te - b.te);
  const rects = [];
  for (const start of sorted) {
    if (!left.has(cellKey(start))) continue;
    let w = 1;
    while (w < maxSide && left.has(cellKey({ tn: start.tn, te: start.te + w }))) w++;
    let h = 1;
    const rowFree = (tn) => {
      for (let i = 0; i < w; i++) if (!left.has(cellKey({ tn, te: start.te + i }))) return false;
      return true;
    };
    while (h < maxSide && rowFree(start.tn + h)) h++;
    for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) left.delete(cellKey({ tn: start.tn + i, te: start.te + j }));
    rects.push({
      minN: start.tn * GRID_SIZE,
      minE: start.te * GRID_SIZE,
      maxN: (start.tn + h) * GRID_SIZE,
      maxE: (start.te + w) * GRID_SIZE,
    });
  }
  return rects;
}

/**
 * Kwadraty przecinające obszar podany w WGS84, razem z informacją, kiedy je pobrano.
 * @param {{ bbox: number[] } | { lat: number, lon: number, radius: number }} shape bbox = [minLon, minLat, maxLon, maxLat]
 * @returns {Promise<{ tn: number, te: number, from_date: string|null, fetched_at: Date|null }[]>}
 */
export async function findCells(db, shape) {
  // bok prostokąta w stopniach jest w EPSG:2180 lekko wygięty – zagęszczamy wierzchołki przed przeliczeniem;
  // promień z małym zapasem, bo odległości na elipsoidzie i w odwzorowaniu różnią się o ok. 0,1%
  const [area, values] = shape.bbox
    ? ['ST_Transform(ST_Segmentize(ST_MakeEnvelope($1, $2, $3, $4, 4326), 0.01), 2180)', shape.bbox]
    : ['ST_Buffer(ST_Transform(ST_SetSRID(ST_MakePoint($1, $2), 4326), 2180), $3 * 1.002)', [shape.lon, shape.lat, shape.radius]];
  const { rows } = await db.query(
    `WITH a AS MATERIALIZED (SELECT ${area} AS g),
     cells AS (
       SELECT tn, te
       FROM a,
            generate_series(floor(ST_YMin(g) / ${GRID_SIZE})::int, floor(ST_YMax(g) / ${GRID_SIZE})::int) AS tn,
            generate_series(floor(ST_XMin(g) / ${GRID_SIZE})::int, floor(ST_XMax(g) / ${GRID_SIZE})::int) AS te
       WHERE ST_Intersects(g, ST_MakeEnvelope(te * ${GRID_SIZE}, tn * ${GRID_SIZE}, (te + 1) * ${GRID_SIZE}, (tn + 1) * ${GRID_SIZE}, 2180))
     )
     SELECT c.tn, c.te, t.from_date, t.fetched_at
     FROM cells c LEFT JOIN wfs_tiles t USING (tn, te)
     ORDER BY c.tn, c.te`,
    values,
  );
  return rows;
}

/** Aktualny stan podanych kwadratów (jak findCells, ale dla znanej listy). */
export async function loadCells(db, cells) {
  const { rows } = await db.query(
    `SELECT c.tn, c.te, t.from_date, t.fetched_at
     FROM unnest($1::int[], $2::int[]) AS c(tn, te) LEFT JOIN wfs_tiles t USING (tn, te)`,
    [cells.map((c) => c.tn), cells.map((c) => c.te)],
  );
  return rows;
}

/** Zapisuje, że kwadraty pobrano w całości (wszystkie warstwy) od daty `from`. */
export async function markCells(db, cells, { from, fetchedAt }) {
  if (!cells.length) return;
  await db.query(
    `INSERT INTO wfs_tiles (tn, te, from_date, fetched_at)
     SELECT c.tn, c.te, $3::date, $4::timestamptz FROM unnest($1::int[], $2::int[]) AS c(tn, te)
     ON CONFLICT (tn, te) DO UPDATE SET from_date = EXCLUDED.from_date, fetched_at = EXCLUDED.fetched_at
     WHERE wfs_tiles.from_date >= EXCLUDED.from_date -- krótszy okres nie odświeża starszych transakcji`,
    [cells.map((c) => c.tn), cells.map((c) => c.te), from, fetchedAt],
  );
}

/** 'missing' – nie pobrano (albo za krótki okres), 'stale' – pobrano dawno, 'fresh' – aktualne. */
export function cellState(cell, { from, maxAgeMs, now = Date.now() }) {
  if (!cell.fetched_at || cell.from_date > from) return 'missing';
  return now - new Date(cell.fetched_at).getTime() > maxAgeMs ? 'stale' : 'fresh';
}
