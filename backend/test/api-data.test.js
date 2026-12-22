// Testy GET /api/health, /api/transactions, /api/coverage i obsługi nieznanych ścieżek (baza rcn_test).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  closeDb, daysAgo, insertTransactions, lockTestDb, resetDb, sql, startServer, tx,
} from './helpers/setup.js';

const C = { lat: 52.2297, lon: 21.0122 };
const PROP_KEYS = ['id', 'date', 'price', 'area_m2', 'price_per_m2', 'market', 'rooms', 'floor', 'address',
  'lat', 'lon', 'type'];

let api;
let unlock;

before(async () => {
  unlock = await lockTestDb();
  await resetDb();
  api = await startServer();
});

after(async () => {
  await api?.close();
  await resetDb().catch(() => {});
  await unlock?.();
  await closeDb();
});

describe('health i 404', () => {
  test('GET /api/health -> ok', async () => {
    const r = await api.get('/api/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { status: 'ok', db: true });
  });

  test('nieznana ścieżka /api/* -> JSON 404', async () => {
    const r = await api.get('/api/nie-ma-mnie');
    assert.equal(r.status, 404);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.equal(typeof r.body.error, 'string');
  });

  test('inna metoda niż GET -> JSON 404', async () => {
    const res = await fetch(new URL('/api/valuation', api.base), { method: 'POST' });
    assert.equal(res.status, 404);
    assert.equal(typeof (await res.json()).error, 'string');
  });
});

describe('coverage', () => {
  test('pusta baza', async () => {
    await resetDb();
    const r = await api.get('/api/coverage');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { total: 0, by_type: [], bbox: null, last_ingest: null });
  });

  test('dane w bazie: liczności bez odstających, zakres dat, bbox, ostatni udany import', async () => {
    await resetDb();
    await insertTransactions([
      tx({ lat: 52.1, lon: 20.9, transaction_date: '2021-03-01' }),
      tx({ lat: 52.3, lon: 21.2, transaction_date: '2024-06-30' }),
      tx({ lat: 52.2, lon: 21.0, transaction_date: '2023-01-01', function: 'użytkowa' }), // liczony (nie odstający)
      tx({ lat: 60.0, lon: 30.0, transaction_date: '2019-01-01', is_outlier: true }), // pomijany
      tx({ property_type: 'dzialka', lat: 52.05, lon: 21.05, transaction_date: '2022-02-02' }),
      tx({ property_type: 'budynek', lat: 52.25, lon: 20.95, transaction_date: '2020-05-05' }),
    ]);
    await sql(`INSERT INTO ingest_runs (started_at, finished_at, status) VALUES
      ('2026-01-01T08:00:00Z', '2026-01-01T09:30:15.123Z', 'ok'),
      ('2026-01-02T08:00:00Z', '2026-01-02T08:10:00Z', 'error'),
      ('2026-01-03T08:00:00Z', NULL, 'running'),
      ('2025-12-01T08:00:00Z', '2025-12-01T09:00:00Z', 'ok')`);

    const r = await api.get('/api/coverage');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      total: 5,
      by_type: [
        { type: 'lokal', count: 3, min_date: '2021-03-01', max_date: '2024-06-30' },
        { type: 'budynek', count: 1, min_date: '2020-05-05', max_date: '2020-05-05' },
        { type: 'dzialka', count: 1, min_date: '2022-02-02', max_date: '2022-02-02' },
      ],
      bbox: [20.9, 52.05, 21.2, 52.3],
      last_ingest: '2026-01-01T09:30:15Z',
    });
  });
});

describe('transactions (GeoJSON)', () => {
  let rows;
  before(async () => {
    await resetDb();
    rows = await insertTransactions([
      tx({ lat: C.lat, lon: C.lon, transaction_date: daysAgo(10), price_per_m2: 15000 }),
      tx({ lat: C.lat + 0.01, lon: C.lon, transaction_date: daysAgo(20), price_per_m2: 16000 }),
      tx({ lat: C.lat - 0.01, lon: C.lon + 0.01, transaction_date: daysAgo(30), price_per_m2: 17000 }),
      tx({ property_type: 'budynek', lat: C.lat, lon: C.lon - 0.01, transaction_date: daysAgo(40),
        area_m2: 150, price_per_m2: 9000, function: 'budynki mieszkalne' }),
      tx({ property_type: 'dzialka', lat: C.lat + 0.02, lon: C.lon, transaction_date: daysAgo(50),
        area_m2: 900, price_per_m2: 2000 }),
      // wykluczane
      tx({ lat: C.lat, lon: C.lon, transaction_date: daysAgo(5), is_outlier: true }),
      tx({ lat: C.lat, lon: C.lon, transaction_date: daysAgo(6), function: 'użytkowa' }),
      tx({ lat: C.lat, lon: C.lon, transaction_date: daysAgo(7), price_per_m2: null, area_m2: null }),
      tx({ lat: C.lat, lon: C.lon, transaction_date: daysAgo(4 * 365) }), // starsze niż 3 lata
      tx({ lat: C.lat + 0.3, lon: C.lon, transaction_date: daysAgo(8) }), // poza bbox
    ]);
  });

  const bbox = [C.lon - 0.05, C.lat - 0.05, C.lon + 0.05, C.lat + 0.05].join(',');

  test('FeatureCollection z punktami w bbox, od najnowszych', async () => {
    const r = await api.get('/api/transactions', { bbox });
    assert.equal(r.status, 200);
    assert.equal(r.body.type, 'FeatureCollection');
    const f = r.body.features;
    assert.deepEqual(f.map((x) => x.properties.id), rows.slice(0, 5).map((x) => x.id));
    for (const feat of f) {
      assert.equal(feat.type, 'Feature');
      assert.equal(feat.geometry.type, 'Point');
      assert.deepEqual(feat.geometry.coordinates, [feat.properties.lon, feat.properties.lat]);
      assert.deepEqual(Object.keys(feat.properties), PROP_KEYS);
      assert.ok(!('distance_m' in feat.properties));
    }
    assert.deepEqual(f[0].geometry.coordinates, [C.lon, C.lat]);
    assert.equal(f[0].properties.price_per_m2, 15000);
    assert.equal(f[0].properties.type, 'lokal');
  });

  test('filtr typu, lat i limit', async () => {
    const b = await api.get('/api/transactions', { bbox, type: 'budynek' });
    assert.deepEqual(b.body.features.map((x) => x.properties.type), ['budynek']);

    const y5 = await api.get('/api/transactions', { bbox, type: 'lokal', years: 5 });
    assert.equal(y5.body.features.length, 4);

    const lim = await api.get('/api/transactions', { bbox, limit: 2 });
    assert.deepEqual(lim.body.features.map((x) => x.properties.id), [rows[0].id, rows[1].id]);
  });

  test('pusty obszar -> pusta kolekcja', async () => {
    const r = await api.get('/api/transactions', { bbox: '18,54,18.1,54.1' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { type: 'FeatureCollection', features: [] });
  });

  const invalid = [
    [{}, /bbox/],
    [{ bbox: '21,52,21.1' }, /minLon,minLat,maxLon,maxLat/],
    [{ bbox: '21,52,abc,52.1' }, /minLon,minLat,maxLon,maxLat/],
    [{ bbox: '21.1,52,21,52.1' }, /mniejsze/],
    [{ bbox: '21,52,21.3,52.1' }, /za duży/],
    [{ bbox: '21,52,21.1,52.25' }, /za duży/],
    [{ bbox: '200,52,200.1,52.1' }, /zakresu/],
    [{ bbox, type: 'dom' }, /typ/],
    [{ bbox, limit: 0 }, /limit/],
    [{ bbox, limit: 5001 }, /limit/],
    [{ bbox, years: 20 }, /years/],
  ];
  for (const [params, re] of invalid) {
    test(`400 dla ${JSON.stringify(params)}`, async () => {
      const r = await api.get('/api/transactions', params);
      assert.equal(r.status, 400);
      assert.match(r.body.error, re);
    });
  }

  test('bbox dokładnie 0,2° × 0,2° jest dozwolony', async () => {
    const r = await api.get('/api/transactions', { bbox: '20.9,52.1,21.1,52.3' });
    assert.equal(r.status, 200);
  });
});
