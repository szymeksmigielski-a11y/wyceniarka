// Dane na żądanie: POST /api/areas, postęp pobierania, odświeżanie i przebudowa fragmentu danych.
// Prawdziwą usługę GUGiK zastępuje lokalna atrapa.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeDb, lockTestDb, loadModules, resetDb, sql, startServer } from './helpers/setup.js';
import { dzialka, lokal, startFakeWfs } from './helpers/fake-wfs.js';
import { puwg1992ToWgs84 } from '../src/lib/puwg1992.js';

const N = 600_000;
const E = 500_000;

/** Prostokąt w metrach względem (N, E) -> bbox w WGS84 leżący w jego środku. */
function bbox(n1, e1, n2, e2) {
  const a = puwg1992ToWgs84(E + e1, N + n1);
  const b = puwg1992ToWgs84(E + e2, N + n2);
  return [a.lon, a.lat, b.lon, b.lat];
}
const CELL = bbox(200, 200, 800, 800); // wnętrze jednego kwadratu siatki
const TWO_CELLS = bbox(200, 200, 800, 1800);

let unlock;
let wfs;
let api;
let runBuild;
let createAreaService;

before(async () => {
  unlock = await lockTestDb();
  const { db } = await loadModules();
  ({ runBuild } = await import('../src/ingest/build.js'));
  ({ createAreaService } = await import('../src/lib/area-service.js'));
  wfs = await startFakeWfs();
  const quiet = { error() {} };
  const areas = createAreaService({ pool: db.pool, wfsUrl: wfs.url, http: { timeoutMs: 5000, retries: 0 }, logger: quiet });
  api = await startServer({ areas });
});

after(async () => {
  await api?.close();
  await wfs?.close();
  await unlock?.();
  await closeDb();
});

beforeEach(async () => {
  await resetDb();
  Object.assign(wfs, { features: [], requests: 0, failWhen: () => false, gate: null });
});

const ask = (shape) => api.post('/api/areas', shape);

async function finished(job) {
  for (let i = 0; i < 400; i += 1) {
    const { status, body } = await api.get(`/api/areas/jobs/${job.id}`);
    assert.equal(status, 200);
    if (body.status === 'done' || body.status === 'error') return body;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('zadanie się nie zakończyło');
}

async function load(shape) {
  const r = await ask(shape);
  assert.equal(r.body.status, 'fetching', JSON.stringify(r.body));
  return finished(r.body.job);
}

const FIELDS = `layer, property_type, tran_id, deed_key, price, area_m2, price_per_m2, is_outlier, outlier_reason,
  parcel_numbers, st_astext(geom, 5) AS geom`;
const transactions = async () => (await sql(`SELECT ${FIELDS} FROM transactions ORDER BY layer, tran_id, deed_key`)).rows;

describe('pobieranie obszaru', () => {
  test('brak danych -> pobranie z WFS -> wynik z bazy bez kolejnych zapytań', async () => {
    wfs.features = [lokal(N + 500, E + 500), lokal(N + 510, E + 500), dzialka(N + 300, E + 300, N + 320, E + 350)];
    const first = await ask({ bbox: CELL });
    assert.equal(first.status, 202);
    assert.equal(first.body.status, 'fetching');
    assert.deepEqual(first.body.tiles, { total: 1, missing: 1, stale: 0 });
    assert.equal(first.body.has_transactions, null);

    const job = await finished(first.body.job);
    assert.deepEqual({ status: job.status, progress: job.progress, fetched: job.fetched, error: job.error },
      { status: 'done', progress: 1, fetched: 3, error: null });

    const requests = wfs.requests;
    const second = await ask({ bbox: CELL });
    assert.equal(second.status, 200);
    assert.equal(second.body.status, 'ready');
    assert.equal(second.body.job, null);
    assert.equal(second.body.refresh, null);
    assert.equal(second.body.has_transactions, true);
    assert.equal(wfs.requests, requests, 'dane z bazy nie wymagają WFS');

    const v = await api.get('/api/valuation', { bbox: CELL.join(','), type: 'lokal', years: 5 });
    assert.equal(v.body.stats.count, 2);
    assert.equal(v.body.stats.median_price_per_m2, 10000);

    const { rows } = await sql('SELECT status, fetched, built, area FROM ingest_runs');
    assert.deepEqual(rows, [{ status: 'ok', fetched: 3, built: 3, area: 'mapa: 1 km²' }]);
  });

  test('pusty obszar też jest zapamiętany, a odpowiedź mówi, że nic tam nie ma', async () => {
    await load({ bbox: CELL });
    const r = await ask({ bbox: CELL });
    assert.equal(r.body.status, 'ready');
    assert.equal(r.body.has_transactions, false);
  });

  test('dociągane są tylko brakujące kwadraty; działa też punkt z promieniem', async () => {
    await load({ bbox: CELL });
    const r = await ask({ bbox: TWO_CELLS });
    assert.deepEqual(r.body.tiles, { total: 2, missing: 1, stale: 0 });
    await finished(r.body.job);

    const center = puwg1992ToWgs84(E + 1000, N + 500);
    const near = await ask({ lat: center.lat, lon: center.lon, radius: 400 });
    assert.equal(near.body.status, 'ready');
    assert.equal(near.body.tiles.total, 2);
    const wide = await ask({ lat: center.lat, lon: center.lon, radius: 1000 });
    assert.equal(wide.body.status, 'fetching');
    await finished(wide.body.job);
  });

  test('dwa jednoczesne żądania tego samego obszaru to jedno zadanie i jedno pobranie', async () => {
    let open;
    wfs.gate = new Promise((resolve) => { open = resolve; });
    const [a, b] = await Promise.all([ask({ bbox: CELL }), ask({ bbox: CELL })]);
    assert.equal(a.body.job.id, b.body.job.id);
    open();
    await finished(a.body.job);
    assert.equal(wfs.requests, 3, 'po jednym zapytaniu hits na warstwę');
  });

  test('nakładające się zadania: drugie nie pobiera tego, co pobrało pierwsze', async () => {
    let open;
    wfs.gate = new Promise((resolve) => { open = resolve; });
    const a = await ask({ bbox: CELL });
    const b = await ask({ bbox: TWO_CELLS });
    assert.notEqual(a.body.job.id, b.body.job.id);
    assert.equal(b.body.job.status, 'queued');
    open();
    await finished(b.body.job);
    const { rows } = await sql("SELECT area FROM ingest_runs ORDER BY id");
    assert.deepEqual(rows.map((r) => r.area), ['mapa: 1 km²', 'mapa: 1 km²']);
  });
});

describe('awarie usługi', () => {
  test('WFS nie działa: zadanie z błędem, obszar nadal brakujący, pobrany wcześniej działa', async () => {
    wfs.features = [lokal(N + 500, E + 500)];
    await load({ bbox: CELL });
    wfs.failWhen = () => true;
    const other = bbox(5200, 5200, 5800, 5800);
    const job = await load({ bbox: other });
    assert.equal(job.status, 'error');
    assert.match(job.error, /GUGiK/);
    assert.equal((await ask({ bbox: CELL })).body.status, 'ready');
    const again = await ask({ bbox: other });
    assert.equal(again.body.status, 'fetching');
    await finished(again.body.job);
  });

  test('błąd jednej warstwy: kwadrat nie jest oznaczony jako pobrany, dane nie znikają', async () => {
    wfs.features = [lokal(N + 500, E + 500), dzialka(N + 300, E + 300, N + 320, E + 350)];
    await load({ bbox: CELL });
    const before = await transactions();
    await sql("UPDATE wfs_tiles SET from_date = '2030-01-01'"); // wymusza ponowne pobranie
    wfs.failWhen = (url) => url.searchParams.get('TYPENAMES') === 'ms:dzialki';
    const job = await load({ bbox: CELL });
    assert.equal(job.status, 'error');
    assert.deepEqual(await transactions(), before);
    assert.equal((await sql("SELECT count(*) AS n FROM wfs_tiles WHERE from_date = '2030-01-01'")).rows[0].n, 1);
  });
});

describe('odświeżanie', () => {
  test('stare dane: wynik od razu, w tle nowa wersja z nowymi gid zastępuje starą', async () => {
    const stays = lokal(N + 500, E + 500);
    const removed = lokal(N + 520, E + 500);
    wfs.features = [stays, removed];
    await load({ bbox: CELL });

    // powiat opublikował dane na nowo: wszystkie gid nowe, jedna transakcja usunięta, jedna dodana
    wfs.features = [{ ...stays, gid: 900_001 }, lokal(N + 540, E + 500, { gid: 900_002, TRAN_LOKALNY_ID_IIP: 'nowa' })];
    await sql("UPDATE wfs_tiles SET fetched_at = now() - interval '40 days'");
    const r = await ask({ bbox: CELL });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'ready');
    assert.equal(r.body.tiles.stale, 1);
    assert.ok(Date.parse(r.body.oldest_fetched_at) < Date.now() - 39 * 86_400_000);
    const job = await finished(r.body.refresh);
    assert.equal(job.status, 'done');

    assert.deepEqual((await transactions()).map((t) => t.tran_id).sort(), ['nowa', stays.props.TRAN_LOKALNY_ID_IIP].sort());
    assert.deepEqual((await sql('SELECT gid FROM rcn_raw ORDER BY gid')).rows.map((x) => x.gid), [900_001, 900_002]);
    assert.equal((await ask({ bbox: CELL })).body.refresh, null, 'po odświeżeniu dane są aktualne');
  });

  test('nieudane odświeżenie nie jest ponawiane przy każdym zapytaniu, stare dane zostają', async () => {
    wfs.features = [lokal(N + 500, E + 500)];
    await load({ bbox: CELL });
    await sql("UPDATE wfs_tiles SET fetched_at = now() - interval '40 days'");
    wfs.failWhen = () => true;
    const r = await ask({ bbox: CELL });
    assert.equal((await finished(r.body.refresh)).status, 'error');
    const again = await ask({ bbox: CELL });
    assert.equal(again.body.status, 'ready');
    assert.equal(again.body.refresh, null);
    assert.equal((await transactions()).length, 1);
  });
});

describe('przebudowa fragmentu', () => {
  test('daje to samo co pełna przebudowa: akt i działka na granicy kwadratów', async () => {
    const deed = { DOK_OZNACZENIE: '77/2026', TRAN_CENA_BRUTTO: '900000' };
    wfs.features = [
      // jeden akt, dwa lokale w sąsiednich kwadratach i jedna cena -> pakiet, wykrywany dopiero z oboma
      lokal(N + 500, E + 900, { ...deed, TRAN_LOKALNY_ID_IIP: 'pakiet-a' }),
      lokal(N + 500, E + 1100, { ...deed, TRAN_LOKALNY_ID_IIP: 'pakiet-b' }),
      // działka przecinająca granicę kwadratów
      dzialka(N + 100, E + 980, N + 150, E + 1040),
      lokal(N + 600, E + 1500),
    ];
    await load({ bbox: CELL });
    const alone = (await transactions()).find((t) => t.tran_id === 'pakiet-a');
    assert.equal(alone.is_outlier, false);

    const r = await ask({ bbox: TWO_CELLS });
    await finished(r.body.job);
    const scoped = await transactions();
    assert.equal(scoped.length, 4);
    for (const id of ['pakiet-a', 'pakiet-b']) {
      assert.match(scoped.find((t) => t.tran_id === id).outlier_reason, /pakiet/);
    }

    const { db } = await loadModules();
    await runBuild(db.pool);
    assert.deepEqual(await transactions(), scoped);
  });
});

describe('walidacja', () => {
  const cases = [
    [undefined, /bbox/],
    [{}, /bbox/],
    [{ bbox: [21, 52, 21.05] }, /minLon/],
    [{ bbox: ['21', '52', '21.05', '52.03'] }, /minLon/],
    [{ bbox: [21, 52, 21.2, 52.2] }, /za duży/],
    [{ bbox: [2.3, 48.8, 2.35, 48.85] }, /poza Polską/],
    [{ lat: 48.85, lon: 2.35, radius: 1000 }, /poza Polską/],
    [{ lat: 52.2, lon: 21, radius: 20000 }, /100–5000/],
    [{ lat: 52.2, lon: 21 }, /radius/],
  ];
  for (const [body, re] of cases) {
    test(`400: ${JSON.stringify(body)}`, async () => {
      const r = await ask(body);
      assert.equal(r.status, 400);
      assert.match(r.body.error, re);
      assert.equal(wfs.requests, 0);
    });
  }

  test('niepoprawny JSON -> 400, nieznane zadanie -> 404', async () => {
    const res = await fetch(`${api.base}/api/areas`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{zepsuty',
    });
    assert.equal(res.status, 400);
    assert.equal((await api.get('/api/areas/jobs/nie-ma')).status, 404);
  });
});
