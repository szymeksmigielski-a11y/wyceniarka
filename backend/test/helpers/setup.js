// Wspólne narzędzia testów API.
// - osobna baza testowa (TEST_DATABASE_URL, domyślnie rcn_test) – NIGDY baza z importu,
// - aplikacja startowana na porcie 0, zapytania przez globalny fetch,
// - blokada doradcza w bazie, żeby pliki testów (uruchamiane równolegle) nie nadpisywały sobie danych.
//
// Moduł nie ma efektów ubocznych przy imporcie (node --test bez argumentów uruchamia też pliki z test/helpers).
import http from 'node:http';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgres://rcn:rcn_dev_password@localhost:5433/rcn_test';

const LOCK_KEY = 7_420_011; // dowolna stała dla pg_advisory_lock

let modules;

/** Ustawia DATABASE_URL na bazę testową i dopiero wtedy importuje db.js / app.js. */
export function loadModules() {
  if (!modules) {
    const dbName = decodeURIComponent(new URL(TEST_DATABASE_URL).pathname.replace(/^\//, ''));
    if (!/test/i.test(dbName)) {
      throw new Error(`Testy muszą używać osobnej bazy (nazwa zawierająca "test"), podano: "${dbName}".`);
    }
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    modules = Promise.all([import('../../src/db.js'), import('../../src/app.js'), import('../../src/schema.js')])
      .then(([db, app, schema]) => ({ db, app, schema }));
  }
  return modules;
}

/** Startuje aplikację na losowym porcie. */
export async function startServer(appOptions = {}) {
  const { app } = await loadModules();
  const instance = app.createApp({ logRequests: false, logger: { error() {} }, ...appOptions });
  const server = http.createServer(instance);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function get(path, params) {
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.append(k, String(v));
    }
    return send(url);
  }

  function post(path, body) {
    return send(new URL(path, base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function send(url, init) {
    const res = await fetch(url, init);
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, body };
  }

  async function close() {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }

  return { base, get, post, close };
}

/** Wyłączny dostęp do bazy testowej na czas pliku testów. Zwraca funkcję zwalniającą. */
export async function lockTestDb() {
  const { db, schema } = await loadModules();
  const client = await db.pool.connect();
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  await schema.ensureSchema(db.pool);
  return async () => {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    } finally {
      client.release();
    }
  };
}

export async function sql(text, values) {
  const { db } = await loadModules();
  return db.pool.query(text, values);
}

export async function resetDb() {
  await sql('TRUNCATE transactions, ingest_runs, rcn_raw, wfs_tiles RESTART IDENTITY');
}

export async function closeDb() {
  const { db } = await loadModules();
  await db.closePool();
}

// ---------------------------------------------------------------------------
// Dane testowe
// ---------------------------------------------------------------------------

const LAYER = { lokal: 'lokale', budynek: 'budynki', dzialka: 'dzialki' };
let seq = 0;

/** Punkt w odległości `distanceM` od (lat, lon) w kierunku `bearingDeg` (sfera, wystarczające do testów). */
export function offsetPoint(lat, lon, distanceM, bearingDeg = 0) {
  const R = 6371008.8;
  const d = distanceM / R;
  const b = (bearingDeg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lon * Math.PI) / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: (p2 * 180) / Math.PI, lon: (l2 * 180) / Math.PI };
}

/** Data 'YYYY-MM-DD' sprzed `days` dni (UTC). */
export function daysAgo(days) {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Wiersz transakcji z rozsądnymi wartościami domyślnymi.
 * `at: { lat, lon, distance, bearing }` – położenie względem punktu.
 */
export function tx(overrides = {}) {
  const { at, ...rest } = overrides;
  seq += 1;
  const type = rest.property_type ?? 'lokal';
  const area = rest.area_m2 === undefined ? 50 : rest.area_m2;
  const ppm2 = rest.price_per_m2 === undefined ? 10000 : rest.price_per_m2;
  let { lat, lon } = rest;
  if (at) ({ lat, lon } = offsetPoint(at.lat, at.lon, at.distance ?? 0, at.bearing ?? 0));
  const row = {
    layer: LAYER[type],
    source_key: `test:${process.pid}:${seq}`,
    property_type: type,
    transaction_date: daysAgo(30),
    market: type === 'dzialka' ? null : 'wtorny',
    function: type === 'lokal' ? 'mieszkalna' : null,
    price: area && ppm2 ? Math.round(area * ppm2) : null,
    area_m2: area,
    price_per_m2: ppm2,
    rooms: type === 'lokal' ? 2 : null,
    floor: type === 'lokal' ? 3 : null,
    address: `ul. Testowa ${seq}, Warszawa`,
    is_outlier: false,
    ...rest,
    lat,
    lon,
  };
  if (!Number.isFinite(row.lat) || !Number.isFinite(row.lon)) throw new Error('tx(): brak położenia (lat/lon albo at)');
  return row;
}

/** Wstawia wiersze; zwraca je uzupełnione o `id`. */
export async function insertTransactions(rows) {
  if (rows.length === 0) return [];
  const { rows: ids } = await sql(
    `INSERT INTO transactions (layer, source_key, property_type, transaction_date, market, function,
                               price, area_m2, price_per_m2, rooms, floor, address, is_outlier, geom)
     SELECT x.layer, x.source_key, x.property_type, x.transaction_date, x.market, x.function,
            x.price, x.area_m2, x.price_per_m2, x.rooms, x.floor, x.address, x.is_outlier,
            ST_SetSRID(ST_MakePoint(x.lon, x.lat), 4326)
     FROM jsonb_to_recordset($1::jsonb) AS x(
       layer text, source_key text, property_type text, transaction_date date, market text, function text,
       price numeric, area_m2 numeric, price_per_m2 numeric, rooms int, floor int, address text,
       is_outlier boolean, lon float8, lat float8)
     RETURNING id, source_key`,
    [JSON.stringify(rows)],
  );
  const byKey = new Map(ids.map((r) => [r.source_key, Number(r.id)]));
  return rows.map((r) => ({ ...r, id: byKey.get(r.source_key) }));
}

/** Kwantyl jak percentile_cont (interpolacja liniowa). */
export function percentileCont(values, q) {
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
