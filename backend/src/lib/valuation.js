// Zapytanie SQL wyceny i mapowanie wyniku na kontrakt GET /api/valuation.
import { roundInt, transactionDto } from './format.js';

export const MAX_LIST = 200;
export const MAX_LIST_AREA = 1000; // dla zaznaczonego obszaru: najnowsze transakcje
export const MIN_COUNT_FOR_ESTIMATE = 5;
export const AREA_TOLERANCE = 0.5; // ±50%

/**
 * Buduje sparametryzowane zapytanie. Jedno zapytanie = statystyki + trend + lista.
 * Warunek przestrzenny ma postać zgodną z indeksem GiST na (geom::geography).
 * Miejsce to punkt z promieniem (lista = najbliższe transakcje) albo prostokąt `bbox` (lista = najnowsze).
 * @param {{lat?:number, lon?:number, radius?:number, bbox?:number[]|null, type:string, years:number,
 *   area:number|null, market:string|null}} q
 */
export function buildValuationQuery(q) {
  const values = [q.type, q.years];
  let place;
  let distance;
  let order;
  if (q.bbox) {
    values.push(...q.bbox);
    place = 't.geom && ST_MakeEnvelope($3, $4, $5, $6, 4326)';
    distance = 'NULL::float8';
    order = `transaction_date DESC, id DESC LIMIT ${MAX_LIST_AREA}`;
  } else {
    values.push(q.lon, q.lat, q.radius);
    const point = 'ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography';
    place = `ST_DWithin(t.geom::geography, ${point}, $5)`;
    distance = `ST_Distance(t.geom::geography, ${point})`;
    order = `distance_m, id LIMIT ${MAX_LIST}`;
  }
  const where = [
    place,
    't.property_type = $1',
    't.transaction_date >= (current_date - make_interval(years => $2::int))::date',
    't.is_outlier = false',
    't.price_per_m2 > 0',
  ];
  if (q.type === 'lokal') where.push("t.function = 'mieszkalna'");
  if (q.market) {
    values.push(q.market);
    where.push(`t.market = $${values.length}`);
  }
  if (q.area !== null && q.area !== undefined) {
    values.push(q.area * (1 - AREA_TOLERANCE), q.area * (1 + AREA_TOLERANCE));
    where.push(`t.area_m2 BETWEEN $${values.length - 1} AND $${values.length}`);
  }

  const text = `
WITH base AS MATERIALIZED (
  SELECT t.id, t.transaction_date, t.price_per_m2,
         ${distance} AS distance_m
  FROM transactions t
  WHERE ${where.join('\n    AND ')}
),
listed AS (
  SELECT id, distance_m FROM base ORDER BY ${order}
)
SELECT
  (SELECT json_build_object(
      'count', count(*),
      'quartiles', percentile_cont(ARRAY[0.25, 0.5, 0.75]) WITHIN GROUP (ORDER BY price_per_m2),
      'mean', avg(price_per_m2),
      'min_date', min(transaction_date),
      'max_date', max(transaction_date))
   FROM base) AS stats,
  (SELECT coalesce(json_agg(json_build_object('period', period, 'median', median, 'count', cnt) ORDER BY period), '[]'::json)
   FROM (SELECT to_char(transaction_date, 'YYYY-"Q"Q') AS period,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY price_per_m2) AS median,
                count(*) AS cnt
         FROM base GROUP BY 1) q) AS trend,
  (SELECT coalesce(json_agg(x ORDER BY x.transaction_date DESC, x.distance_m, x.id), '[]'::json)
   FROM (SELECT t.id, t.transaction_date, t.price, t.area_m2, t.price_per_m2, t.market, t.rooms, t.floor,
                t.address, n.distance_m, ST_Y(t.geom) AS lat, ST_X(t.geom) AS lon
         FROM listed n JOIN transactions t ON t.id = n.id) x) AS transactions`;

  return { text, values };
}

/** Wiersz z bazy -> odpowiedź API. */
export function mapValuationResult(row, q) {
  const s = row?.stats ?? { count: 0 };
  const count = Number(s.count) || 0;
  const [p25, median, p75] = count > 0 && Array.isArray(s.quartiles) ? s.quartiles.map(roundInt) : [null, null, null];

  const stats = {
    count,
    median_price_per_m2: median,
    p25_price_per_m2: p25,
    p75_price_per_m2: p75,
    mean_price_per_m2: count > 0 ? roundInt(s.mean) : null,
    min_date: count > 0 ? s.min_date : null,
    max_date: count > 0 ? s.max_date : null,
  };

  // szacunek liczony z zaokrąglonych cen za m² – spójny z wartościami pokazywanymi użytkownikowi
  const estimate = q.area !== null && q.area !== undefined && count >= MIN_COUNT_FOR_ESTIMATE
    ? {
      low: Math.round(q.area * p25),
      median: Math.round(q.area * median),
      high: Math.round(q.area * p75),
    }
    : null;

  const trend = (row?.trend ?? []).map((t) => ({
    period: t.period,
    median_price_per_m2: roundInt(t.median),
    count: Number(t.count),
  }));

  const transactions = (row?.transactions ?? []).map((r) => transactionDto(r));

  return {
    query: {
      lat: q.lat ?? null,
      lon: q.lon ?? null,
      radius: q.radius ?? null,
      bbox: q.bbox ?? null,
      type: q.type,
      years: q.years,
      area: q.area ?? null,
      market: q.market ?? null,
    },
    stats,
    estimate,
    trend,
    transactions,
  };
}
