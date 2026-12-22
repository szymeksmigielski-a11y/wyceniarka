// Testy GET /api/valuation na bazie testowej (rcn_test) z własnymi danymi.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  closeDb, daysAgo, insertTransactions, lockTestDb, percentileCont, resetDb, startServer, tx,
} from './helpers/setup.js';

// Osobne „skupiska” danych, oddalone od siebie o > 15 km, żeby scenariusze się nie mieszały.
const P1 = { lat: 52.2297, lon: 21.0122 }; // statystyki, wykluczenia, rynek, typy
const P2 = { lat: 52.4, lon: 21.0122 }; // filtr powierzchni
const P3 = { lat: 52.05, lon: 21.0122 }; // trend kwartalny
const P4 = { lat: 52.2297, lon: 20.7 }; // limit 200 i sortowanie
const EMPTY = { lat: 54.0, lon: 18.0 }; // brak danych

const ITEM_KEYS = ['id', 'date', 'price', 'area_m2', 'price_per_m2', 'market', 'rooms', 'floor', 'address',
  'distance_m', 'lat', 'lon'];

let api;
let unlock;
const ids = {};
const year = new Date().getUTCFullYear();

before(async () => {
  unlock = await lockTestDb();
  await resetDb();
  api = await startServer();

  // --- P1: 10 „dobrych” lokali mieszkalnych: 10 000 … 19 000 zł/m², 4 z rynku pierwotnego
  const main = Array.from({ length: 10 }, (_, i) => tx({
    at: { ...P1, distance: 60 + 80 * i, bearing: i * 36 },
    price_per_m2: 10000 + 1000 * i,
    area_m2: 50,
    transaction_date: daysAgo(20 + 30 * i),
    market: i < 4 ? 'pierwotny' : 'wtorny',
  }));
  const excluded = {
    outlier: tx({ at: { ...P1, distance: 100 }, price_per_m2: 99000, is_outlier: true }),
    uzytkowy: tx({ at: { ...P1, distance: 150 }, price_per_m2: 50000, function: 'użytkowa' }),
    noPpm2: tx({ at: { ...P1, distance: 200 }, price_per_m2: null, area_m2: null, price: 500000 }),
    zeroPpm2: tx({ at: { ...P1, distance: 210 }, price_per_m2: 0 }),
    far: tx({ at: { ...P1, distance: 1500, bearing: 90 }, price_per_m2: 30000 }),
    old: tx({ at: { ...P1, distance: 300 }, price_per_m2: 30000, transaction_date: daysAgo(4 * 365 + 30) }),
  };
  const others = [
    tx({ property_type: 'budynek', at: { ...P1, distance: 250 }, area_m2: 150, price_per_m2: 8000,
      function: 'budynki mieszkalne', market: 'pierwotny' }),
    tx({ property_type: 'budynek', at: { ...P1, distance: 350 }, area_m2: 180, price_per_m2: 9000,
      function: 'budynki mieszkalne', market: 'wtorny' }),
    tx({ property_type: 'dzialka', at: { ...P1, distance: 400 }, area_m2: 800, price_per_m2: 1500 }),
  ];

  // --- P2: powierzchnie 20…100 m², ceny 9000 + 100·i
  const areas = [20, 25, 30, 50, 70, 75, 80, 100];
  const areaRows = areas.map((a, i) => tx({
    at: { ...P2, distance: 100 + 50 * i, bearing: i * 45 }, area_m2: a, price_per_m2: 9000 + 100 * i,
  }));

  // --- P3: trend kwartalny (wszystkie daty < 3 lat wstecz)
  const trendRows = [
    [`${year - 2}-11-15`, 9000],
    [`${year - 1}-02-10`, 10000],
    [`${year - 1}-03-20`, 12001],
    [`${year - 1}-05-10`, 13000],
    [`${year - 1}-07-01`, 16000],
    [`${year - 1}-08-10`, 14000],
    [`${year - 1}-09-05`, 15000],
  ].map(([d, p], i) => tx({ at: { ...P3, distance: 100 + 40 * i, bearing: 10 * i }, transaction_date: d, price_per_m2: p }));

  // --- P4: 250 transakcji; 200 najbliższych w 10–607 m, pozostałe 800–947 m
  const many = Array.from({ length: 250 }, (_, i) => tx({
    at: { ...P4, distance: i < 200 ? 10 + 3 * i : 800 + 3 * (i - 200), bearing: (i * 137) % 360 },
    price_per_m2: 10000 + i,
    transaction_date: daysAgo(1 + ((i * 7919) % 1000)),
  }));

  const inserted = await insertTransactions([
    ...main, ...Object.values(excluded), ...others, ...areaRows, ...trendRows, ...many,
  ]);
  const byKey = new Map(inserted.map((r) => [r.source_key, r]));
  ids.main = main.map((r) => byKey.get(r.source_key).id);
  ids.excluded = Object.fromEntries(Object.entries(excluded).map(([k, r]) => [k, byKey.get(r.source_key).id]));
  ids.manyNear = many.slice(0, 200).map((r) => byKey.get(r.source_key).id);
  ids.manyRows = many.map((r) => byKey.get(r.source_key));
  ids.areaRows = areaRows;
});

after(async () => {
  await api?.close();
  await resetDb().catch(() => {});
  await unlock?.();
  await closeDb();
});

const valuation = (params) => api.get('/api/valuation', params);

describe('walidacja parametrów', () => {
  const cases = [
    [{}, /lat/],
    [{ lat: 52.2 }, /lon/],
    [{ lat: 52.2, lon: 21 }, /type/],
    [{ lat: 52.2, lon: 21, type: 'dom' }, /typ nieruchomości/],
    [{ lat: 91, lon: 21, type: 'lokal' }, /lat.*zakresie/],
    [{ lat: 52.2, lon: 'abc', type: 'lokal' }, /lon.*liczbą/],
    [{ lat: 52.2, lon: '21e1', type: 'lokal' }, /lon.*liczbą/],
    [{ lat: 52.2, lon: 21, type: 'lokal', radius: 99 }, /radius.*100–5000/],
    [{ lat: 52.2, lon: 21, type: 'lokal', radius: 5001 }, /radius.*100–5000/],
    [{ lat: 52.2, lon: 21, type: 'lokal', years: 0 }, /years.*1–10/],
    [{ lat: 52.2, lon: 21, type: 'lokal', years: 11 }, /years.*1–10/],
    [{ lat: 52.2, lon: 21, type: 'lokal', years: 2.5 }, /years.*całkowitą/],
    [{ lat: 52.2, lon: 21, type: 'lokal', area: 0 }, /area.*większy od 0/],
    [{ lat: 52.2, lon: 21, type: 'lokal', area: -5 }, /area/],
    [{ lat: 52.2, lon: 21, type: 'lokal', area: 'abc' }, /area.*liczbą/],
    [{ lat: 52.2, lon: 21, type: 'lokal', area: 2_000_000 }, /area/],
    [{ lat: 52.2, lon: 21, type: 'lokal', market: 'nowy' }, /rynek/],
  ];
  for (const [params, re] of cases) {
    test(`400 dla ${JSON.stringify(params)}`, async () => {
      const r = await valuation(params);
      assert.equal(r.status, 400);
      assert.match(r.headers.get('content-type'), /application\/json/);
      assert.equal(typeof r.body.error, 'string');
      assert.match(r.body.error, re);
    });
  }

  test('400 dla powtórzonego parametru', async () => {
    const r = await api.get('/api/valuation?lat=52.2&lon=21&type=lokal&type=budynek');
    assert.equal(r.status, 400);
    assert.match(r.body.error, /type/);
  });
});

describe('wycena', () => {
  test('brak transakcji: stats null, estimate null, puste listy', async () => {
    const r = await valuation({ ...EMPTY, type: 'lokal', area: 50 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      query: { lat: EMPTY.lat, lon: EMPTY.lon, radius: 1000, bbox: null, type: 'lokal', years: 3, area: 50, market: null },
      stats: {
        count: 0, median_price_per_m2: null, p25_price_per_m2: null, p75_price_per_m2: null,
        mean_price_per_m2: null, min_date: null, max_date: null,
      },
      estimate: null,
      trend: [],
      transactions: [],
    });
  });

  test('statystyki i percentyle na znanym zbiorze (wykluczenia pominięte)', async () => {
    const r = await valuation({ ...P1, type: 'lokal' });
    assert.equal(r.status, 200);
    const prices = Array.from({ length: 10 }, (_, i) => 10000 + 1000 * i);
    assert.deepEqual(r.body.stats, {
      count: 10,
      median_price_per_m2: 14500,
      p25_price_per_m2: Math.round(percentileCont(prices, 0.25)), // 12250
      p75_price_per_m2: Math.round(percentileCont(prices, 0.75)), // 16750
      mean_price_per_m2: 14500,
      min_date: daysAgo(290),
      max_date: daysAgo(20),
    });
    assert.equal(r.body.stats.p25_price_per_m2, 12250);
    assert.equal(r.body.stats.p75_price_per_m2, 16750);
    assert.equal(r.body.estimate, null, 'bez area nie ma szacunku');
    assert.deepEqual(r.body.query, { ...P1, radius: 1000, bbox: null, type: 'lokal', years: 3, area: null, market: null });
  });

  test('odstające, niemieszkalne, bez ceny za m², za daleko i za stare nie trafiają na listę', async () => {
    const r = await valuation({ ...P1, type: 'lokal' });
    const got = r.body.transactions.map((t) => t.id).sort((a, b) => a - b);
    assert.deepEqual(got, [...ids.main].sort((a, b) => a - b));
    for (const id of Object.values(ids.excluded)) assert.ok(!got.includes(id));
  });

  test('element listy ma pola z kontraktu, lista posortowana od najnowszej', async () => {
    const r = await valuation({ ...P1, type: 'lokal' });
    const list = r.body.transactions;
    assert.equal(list.length, 10);
    for (const t of list) {
      assert.deepEqual(Object.keys(t), ITEM_KEYS);
      assert.match(t.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(Number.isInteger(t.price_per_m2));
      assert.ok(Number.isInteger(t.distance_m));
      assert.equal(t.area_m2, 50);
      assert.equal(t.price, t.price_per_m2 * 50);
      assert.equal(t.rooms, 2);
      assert.equal(t.floor, 3);
      assert.ok(Math.abs(t.lat - P1.lat) < 0.01 && Math.abs(t.lon - P1.lon) < 0.02);
    }
    const dates = list.map((t) => t.date);
    assert.deepEqual(dates, [...dates].sort().reverse());
    // najnowsza: 60 m od punktu (i = 0)
    assert.equal(list[0].date, daysAgo(20));
    assert.ok(Math.abs(list[0].distance_m - 60) <= 1, `distance_m = ${list[0].distance_m}`);
  });

  test('szacunek = area × (p25, mediana, p75)', async () => {
    const r = await valuation({ ...P1, type: 'lokal', area: 50 });
    assert.equal(r.body.stats.count, 10);
    assert.deepEqual(r.body.estimate, { low: 50 * 12250, median: 50 * 14500, high: 50 * 16750 });
  });

  test('filtr lat wstecz (years)', async () => {
    const r3 = await valuation({ ...P1, type: 'lokal', years: 3 });
    const r5 = await valuation({ ...P1, type: 'lokal', years: 5 });
    assert.equal(r3.body.stats.count, 10);
    assert.equal(r5.body.stats.count, 11);
    assert.ok(r5.body.transactions.some((t) => t.id === ids.excluded.old));
  });

  test('filtr promienia (radius)', async () => {
    const r = await valuation({ ...P1, type: 'lokal', radius: 2000 });
    assert.equal(r.body.stats.count, 11);
    const far = r.body.transactions.find((t) => t.id === ids.excluded.far);
    assert.ok(far && Math.abs(far.distance_m - 1500) < 10, `far.distance_m = ${far?.distance_m}`);
  });

  test('filtr rynku; szacunek null, gdy count < 5', async () => {
    const prim = await valuation({ ...P1, type: 'lokal', market: 'pierwotny', area: 50 });
    assert.equal(prim.body.stats.count, 4);
    assert.equal(prim.body.stats.median_price_per_m2, 11500);
    assert.equal(prim.body.estimate, null);
    assert.equal(prim.body.query.market, 'pierwotny');
    assert.ok(prim.body.transactions.every((t) => t.market === 'pierwotny'));

    const wt = await valuation({ ...P1, type: 'lokal', market: 'wtorny', area: 50 });
    assert.equal(wt.body.stats.count, 6);
    assert.ok(wt.body.transactions.every((t) => t.market === 'wtorny'));
    assert.notEqual(wt.body.estimate, null);
  });

  test('typy budynek/dzialka: bez filtra funkcji lokalu, rynek ignorowany', async () => {
    const b = await valuation({ ...P1, type: 'budynek', market: 'pierwotny' });
    assert.equal(b.status, 200);
    assert.equal(b.body.query.market, null);
    assert.equal(b.body.stats.count, 2);
    assert.equal(b.body.stats.median_price_per_m2, 8500);

    const d = await valuation({ ...P1, type: 'dzialka' });
    assert.equal(d.body.stats.count, 1);
    assert.equal(d.body.transactions[0].market, null);
    assert.equal(d.body.transactions[0].rooms, null);
  });

  test('filtr powierzchni ±50% (granice włącznie)', async () => {
    const all = await valuation({ ...P2, type: 'lokal' });
    assert.equal(all.body.stats.count, 8);

    const r = await valuation({ ...P2, type: 'lokal', area: '50,0' });
    assert.equal(r.status, 200);
    assert.equal(r.body.query.area, 50);
    assert.equal(r.body.stats.count, 5);
    assert.deepEqual(r.body.transactions.map((t) => t.area_m2).sort((a, b) => a - b), [25, 30, 50, 70, 75]);
    // ceny 9100…9500 -> p25 9200, mediana 9300, p75 9400
    assert.deepEqual(r.body.estimate, { low: 460000, median: 465000, high: 470000 });
  });

  test('trend kwartalny: YYYY-Qn rosnąco, mediana zaokrąglona, tylko niepuste kwartały', async () => {
    const r = await valuation({ ...P3, type: 'lokal' });
    assert.deepEqual(r.body.trend, [
      { period: `${year - 2}-Q4`, median_price_per_m2: 9000, count: 1 },
      { period: `${year - 1}-Q1`, median_price_per_m2: 11001, count: 2 }, // (10000 + 12001) / 2 = 11000.5
      { period: `${year - 1}-Q2`, median_price_per_m2: 13000, count: 1 },
      { period: `${year - 1}-Q3`, median_price_per_m2: 15000, count: 3 },
    ]);
    assert.equal(r.body.stats.count, 7);
  });

  test('zaznaczony obszar (bbox): tylko transakcje z prostokąta, bez odległości, od najnowszej', async () => {
    const circle = await valuation({ ...P1, type: 'lokal', radius: 1000 });
    const box = [P1.lon - 0.02, P1.lat - 0.012, P1.lon + 0.02, P1.lat + 0.012];
    const r = await valuation({ bbox: box.join(','), type: 'lokal' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.query, {
      lat: null, lon: null, radius: null, bbox: box, type: 'lokal', years: 3, area: null, market: null,
    });
    assert.ok(r.body.stats.count >= circle.body.stats.count);
    for (const t of r.body.transactions) {
      assert.equal(t.distance_m, null);
      assert.ok(t.lon >= box[0] && t.lon <= box[2] && t.lat >= box[1] && t.lat <= box[3]);
    }
    const dates = r.body.transactions.map((t) => t.date);
    assert.deepEqual(dates, [...dates].sort().reverse());

    // połowa prostokąta – mniej transakcji, a reszta w drugiej połowie
    const west = await valuation({ bbox: [box[0], box[1], P1.lon + 0.0001, box[3]].join(','), type: 'lokal' });
    const east = await valuation({ bbox: [P1.lon + 0.0001, box[1], box[2], box[3]].join(','), type: 'lokal' });
    assert.equal(west.body.stats.count + east.body.stats.count, r.body.stats.count);
  });

  test('bbox: błędne parametry -> 400', async () => {
    for (const [params, re] of [
      [{ bbox: '21,52,21.05,52.03', lat: 52, lon: 21 }, /nie oba/],
      [{ bbox: '21,52,21.05' }, /minLon,minLat/],
      [{ bbox: '21,52,21.3,52.3' }, /za duży/],
    ]) {
      const r = await valuation({ ...params, type: 'lokal' });
      assert.equal(r.status, 400);
      assert.match(r.body.error, re);
    }
  });

  test('lista: maks. 200 najbliższych, posortowanych od najnowszej; count = wszystkie', async () => {
    const r = await valuation({ ...P4, type: 'lokal' });
    assert.equal(r.body.stats.count, 250);
    const list = r.body.transactions;
    assert.equal(list.length, 200);
    assert.deepEqual(list.map((t) => t.id).sort((a, b) => a - b), [...ids.manyNear].sort((a, b) => a - b));
    assert.ok(list.every((t) => t.distance_m < 700));
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1];
      const cur = list[i];
      assert.ok(prev.date > cur.date || (prev.date === cur.date && prev.distance_m <= cur.distance_m),
        `kolejność na pozycji ${i}: ${prev.date}/${prev.distance_m} -> ${cur.date}/${cur.distance_m}`);
    }
    // statystyki liczone ze wszystkich 250, nie tylko z listy
    const all = ids.manyRows.map((t) => t.price_per_m2);
    assert.equal(r.body.stats.median_price_per_m2, Math.round(percentileCont(all, 0.5)));
  });
});
