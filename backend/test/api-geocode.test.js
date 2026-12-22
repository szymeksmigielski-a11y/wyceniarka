// Testy GET /api/geocode z atrapą fetch (bez sieci) + testy jednostkowe mapowania i przeliczeń.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import {
  createGeocoder, nominatimLabel, parseUugResponse, shortStreet, toUugAddress,
} from '../src/lib/geocoder.js';
import { puwg1992ToWgs84 } from '../src/lib/puwg1992.js';
import { closeDb, startServer } from './helpers/setup.js';

// --- odpowiedzi skopiowane z prawdziwych wywołań UUG / Nominatim (skrócone) ---------------

const UUG_ZLOTA_44 = {
  type: 'address', 'max results limit': 15, 'min accuracy limit': 0.4, 'only exact numbers': 1,
  'found objects': 15, 'returned objects': 1,
  results: {
    1: {
      city: 'Warszawa', citypart: null, street: 'ulica Złota', number: '44', teryt: '146501', simc: '0918123',
      ulic: '26188', code: '00-120', jednostka: '{Polska,mazowieckie,Warszawa,Warszawa}',
      x: '636720.03', y: '486891.89', geometry_wkt: 'POINT(636720.03 486891.89)', accuracy: '0.75', id: 1,
    },
  },
  'request time': 0.0125,
};

const UUG_ADDRESS_EMPTY = {
  type: 'address', 'max results limit': 15, 'only exact numbers': 1, 'found objects': 15,
  'returned objects': 0, results: null,
};

const marszalkowska = (n, x, y, code = '00-110') => ({
  city: 'Warszawa', citypart: null, street: 'ulica Marszałkowska', number: n, code,
  jednostka: '{Polska,mazowieckie,Warszawa,Warszawa}', x: String(x), y: String(y),
  geometry_wkt: `POINT(${x} ${y})`,
});
const UUG_MARSZALKOWSKA_FUZZY = {
  type: 'address', 'only exact numbers': 0, 'found objects': 15, 'returned objects': 7,
  results: {
    1: marszalkowska('10/16', 638002.29, 485217.25, '00-590'),
    2: marszalkowska('105', 637105.23, 487254.05),
    3: marszalkowska('107', 637054.86, 487391.42),
    4: marszalkowska('103', 637140.11, 487160.0),
    5: marszalkowska('1', 638009.0, 485060.0, '00-624'),
    6: marszalkowska('100', 637200.0, 487000.0),
    7: marszalkowska('101', 637210.0, 487010.0),
  },
};

const UUG_STREET = {
  type: 'street', 'found objects': 2,
  results: {
    1: { street: 'ulica Złota', city: 'Warszawa', x: '636685.89', y: '486859.72',
      geometry_wkt: 'MULTILINESTRING((636600 486800,636700 486900))', jednostka: '{Warszawa,146501}' },
    2: { street: 'Aleje Jerozolimskie', city: 'Warszawa', x: '634980.7', y: '485820.48',
      geometry_wkt: 'MULTILINESTRING((634900 485800,635000 485850))', jednostka: '{Warszawa,146501}' },
  },
};

const UUG_CITY = {
  type: 'city', 'found objects': 2,
  results: {
    1: { city: 'Marki', voivodeship: 'łódzkie', county: 'bełchatowski', commune: 'Drużbice',
      x: '523436', y: '398347', geometry_wkt: 'POINT(523436 398347)',
      jednostka: '{Polska,łódzkie,bełchatowski,Drużbice}' },
    2: { city: 'Marki', voivodeship: 'mazowieckie', county: 'wołomiński', commune: 'Marki',
      x: '644234.29', y: '499514.03', geometry_wkt: 'POINT(644234.29 499514.03)',
      jednostka: '{Polska,mazowieckie,wołomiński,Marki}' },
  },
};

const MARSZ_DISPLAY = 'Marszałkowska, Oleandrów, Śródmieście Południowe, Śródmieście, Warszawa, województwo mazowieckie, 00-590, Polska';
const NOMINATIM_MARSZ = [
  { lat: '52.2156476', lon: '21.0207511', display_name: `10/16, ${MARSZ_DISPLAY}` },
  { lat: '52.2157962', lon: '21.0205925', display_name: `Bar Mleczny Prasowy, 10/16, ${MARSZ_DISPLAY}` },
  { lat: '52.2156017', lon: '21.0207027', display_name: `Żabka, 10/16, ${MARSZ_DISPLAY}` },
  { lat: '50.0647', lon: '19.9450', display_name: 'Marszałkowska, Stare Miasto, Kraków, województwo małopolskie, Polska' },
];

// --- atrapa fetch -------------------------------------------------------------------------

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8' },
});

/** handler(url, init) -> Response; wywołania zapisywane w fn.calls */
function stubFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ url: u, headers: init.headers ?? {} });
    return handler(u, init);
  };
  fn.calls = calls;
  fn.uug = () => calls.filter((c) => c.url.host === 'services.gugik.gov.pl');
  fn.nominatim = () => calls.filter((c) => c.url.host === 'nominatim.openstreetmap.org');
  return fn;
}

const isUug = (u) => u.host === 'services.gugik.gov.pl';

const servers = [];
async function serverWith(fetchImpl, geocoderOpts = {}) {
  const geocoder = createGeocoder({ fetch: fetchImpl, nominatimMinIntervalMs: 0, log: () => {}, ...geocoderOpts });
  const s = await startServer({ geocoder });
  servers.push(s);
  return s;
}

after(async () => {
  await Promise.all(servers.map((s) => s.close()));
  await closeDb();
});

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// --------------------------------------------------------------------------------------------

describe('GET /api/geocode', () => {
  test('UUG: format zapytania, przeliczenie EPSG:2180 -> WGS84, czytelna etykieta', async () => {
    const f = stubFetch((u) => (isUug(u) ? json(UUG_ZLOTA_44) : json([])));
    const api = await serverWith(f);
    const r = await api.get('/api/geocode', { q: 'ul. Złota 44, 00-120 Warszawa' });

    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-geocoder-source'), 'uug');
    assert.equal(r.body.results.length, 1);
    const [hit] = r.body.results;
    assert.equal(hit.label, 'ul. Złota 44, 00-120 Warszawa');
    // wartości referencyjne: PostGIS ST_Transform(ST_SetSRID(ST_MakePoint(636720.03, 486891.89), 2180), 4326)
    assert.ok(near(hit.lat, 52.2310753715), `lat ${hit.lat}`);
    assert.ok(near(hit.lon, 21.0025622323), `lon ${hit.lon}`);

    assert.equal(f.calls.length, 1);
    const { url, headers } = f.calls[0];
    assert.equal(url.origin + url.pathname, 'https://services.gugik.gov.pl/uug/');
    assert.deepEqual([...url.searchParams.keys()].sort(), ['address', 'request']);
    assert.equal(url.searchParams.get('request'), 'GetAddress');
    assert.equal(url.searchParams.get('address'), 'Warszawa, ul. Złota 44'); // "Miejscowość, Ulica Numer"
    assert.equal(headers['User-Agent'], 'wyceniarka-dev/0.1');
  });

  test('UUG: brak dokładnego numeru -> ponowienie z exact_number=0, maks. 5 wyników', async () => {
    const f = stubFetch((u) => {
      if (!isUug(u)) return json([]);
      return json(u.searchParams.get('exact_number') === '0' ? UUG_MARSZALKOWSKA_FUZZY : UUG_ADDRESS_EMPTY);
    });
    const api = await serverWith(f);
    const r = await api.get('/api/geocode', { q: 'Marszałkowska 10, Warszawa' });

    assert.equal(r.status, 200);
    assert.equal(r.body.results.length, 5);
    assert.equal(r.body.results[0].label, 'ul. Marszałkowska 10/16, 00-590 Warszawa');
    assert.ok(near(r.body.results[0].lat, 52.2157, 1e-3) && near(r.body.results[0].lon, 21.0206, 1e-3));
    for (const res of r.body.results) assert.deepEqual(Object.keys(res), ['label', 'lat', 'lon']);
    assert.deepEqual(f.uug().map((c) => c.url.searchParams.get('exact_number')), [null, '0']);
    assert.equal(f.nominatim().length, 0);
  });

  test('UUG: wyniki typu ulica i miejscowość', async () => {
    const f = stubFetch((u) => {
      const a = u.searchParams.get('address');
      return json(a === 'Marki' ? UUG_CITY : UUG_STREET);
    });
    const api = await serverWith(f);

    const s = await api.get('/api/geocode', { q: 'Warszawa, Zło' });
    assert.deepEqual(s.body.results.map((x) => x.label), ['ul. Złota, Warszawa', 'al. Jerozolimskie, Warszawa']);

    const c = await api.get('/api/geocode', { q: 'Marki' });
    // miasto Marki (gmina miejska) przed wsią o tej samej nazwie
    assert.deepEqual(c.body.results.map((x) => x.label), [
      'Marki, woj. mazowieckie',
      'Marki, gm. Drużbice, woj. łódzkie',
    ]);
    assert.ok(near(c.body.results[0].lat, 52.3425937034) && near(c.body.results[0].lon, 21.1179504639));
  });

  test('UUG bez wyników -> Nominatim (format zapytania, etykiety, usuwanie duplikatów)', async () => {
    const f = stubFetch((u) => (isUug(u) ? json(UUG_ADDRESS_EMPTY) : json(NOMINATIM_MARSZ)));
    const api = await serverWith(f);
    const r = await api.get('/api/geocode', { q: '  Marszałkowska   10/16,Warszawa ' });

    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-geocoder-source'), 'nominatim');
    assert.deepEqual(r.body.results, [
      { label: 'Marszałkowska 10/16, Oleandrów, Śródmieście Południowe, Śródmieście, Warszawa, 00-590',
        lat: 52.215648, lon: 21.020751 },
      { label: 'Marszałkowska, Stare Miasto, Kraków', lat: 50.0647, lon: 19.945 },
    ]);

    const [n] = f.nominatim();
    assert.equal(n.url.origin + n.url.pathname, 'https://nominatim.openstreetmap.org/search');
    assert.deepEqual(Object.fromEntries(n.url.searchParams), {
      format: 'jsonv2', countrycodes: 'pl', limit: '5', q: 'Marszałkowska 10/16, Warszawa',
    });
    assert.equal(n.headers['User-Agent'], 'wyceniarka-dev/0.1');
  });

  for (const [name, uugResponse] of [
    ['wyjątek sieci', () => { throw new TypeError('fetch failed'); }],
    ['HTTP 500', () => json({ error: 'x' }, 500)],
    ['odpowiedź nie-JSON', () => new Response('Blad zapytania.', { status: 200 })],
  ]) {
    test(`awaria UUG (${name}) -> Nominatim`, async () => {
      const f = stubFetch((u) => (isUug(u) ? uugResponse() : json(NOMINATIM_MARSZ.slice(0, 1))));
      const api = await serverWith(f);
      const r = await api.get('/api/geocode', { q: 'Marszałkowska 10/16, Warszawa' });
      assert.equal(r.status, 200);
      assert.equal(r.body.results.length, 1);
      assert.equal(r.headers.get('x-geocoder-source'), 'nominatim');
    });
  }

  test('przekroczony czas UUG -> Nominatim', async () => {
    const f = stubFetch((u, init) => {
      if (!isUug(u)) return json(NOMINATIM_MARSZ.slice(0, 1));
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    });
    const api = await serverWith(f, { timeoutMs: 300 });
    const t0 = Date.now();
    const r = await api.get('/api/geocode', { q: 'Marszałkowska 10/16, Warszawa' });
    assert.equal(r.status, 200);
    assert.equal(r.body.results.length, 1);
    assert.ok(Date.now() - t0 < 3000);
  });

  test('obie usługi niedostępne -> 502 z polskim komunikatem', async () => {
    const f = stubFetch(() => json({}, 503));
    const api = await serverWith(f);
    const r = await api.get('/api/geocode', { q: 'Złota 44, Warszawa' });
    assert.equal(r.status, 502);
    assert.match(r.body.error, /niedostępna/);
  });

  test('mode=suggest: tylko UUG, bez Nominatim (polityka: zakaz autouzupełniania)', async () => {
    const f = stubFetch((u) => (isUug(u) ? json(UUG_ADDRESS_EMPTY) : json(NOMINATIM_MARSZ)));
    const api = await serverWith(f);
    const s = await api.get('/api/geocode', { q: 'Marszałkowska 10, Warszawa', mode: 'suggest' });
    assert.equal(s.status, 200);
    assert.deepEqual(s.body, { results: [] });
    assert.equal(f.nominatim().length, 0);

    // pełne wyszukiwanie (bez mode) nadal korzysta z Nominatim i nie dostaje pustego wyniku z cache podpowiedzi
    const full = await api.get('/api/geocode', { q: 'Marszałkowska 10, Warszawa' });
    assert.equal(full.status, 200);
    assert.ok(full.body.results.length > 0);
    assert.equal(f.nominatim().length, 1);
  });

  test('mode=suggest: awaria UUG -> 502', async () => {
    const f = stubFetch((u) => (isUug(u) ? json({}, 503) : json(NOMINATIM_MARSZ)));
    const api = await serverWith(f);
    const r = await api.get('/api/geocode', { q: 'Złota 44, Warszawa', mode: 'suggest' });
    assert.equal(r.status, 502);
    assert.equal(f.nominatim().length, 0);
  });

  test('nic nie znaleziono -> 200 i pusta lista', async () => {
    const f = stubFetch((u) => (isUug(u) ? json(UUG_ADDRESS_EMPTY) : json([])));
    const api = await serverWith(f);
    const r = await api.get('/api/geocode', { q: 'Nieistniejąca 999, Xyz' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { results: [] });
  });

  test('cache: to samo zapytanie (inna wielkość liter/spacje) nie trafia ponownie do UUG', async () => {
    const f = stubFetch((u) => (isUug(u) ? json(UUG_ZLOTA_44) : json([])));
    const api = await serverWith(f);
    const a = await api.get('/api/geocode', { q: 'Złota 44, Warszawa' });
    const b = await api.get('/api/geocode', { q: '  złota 44 ,  WARSZAWA' });
    assert.deepEqual(a.body, b.body);
    assert.equal(f.calls.length, 1);
  });

  test('walidacja q', async () => {
    const f = stubFetch(() => json(UUG_ZLOTA_44));
    const api = await serverWith(f);
    for (const q of [undefined, '   ', 'ab', 'x'.repeat(201)]) {
      const r = await api.get('/api/geocode', q === undefined ? {} : { q });
      assert.equal(r.status, 400, `q=${q}`);
      assert.equal(typeof r.body.error, 'string');
    }
    assert.equal(f.calls.length, 0);
  });

  test('nieoczekiwany błąd -> 500 bez szczegółów technicznych', async () => {
    const api = await startServer({ geocoder: { search: async () => { throw new Error('tajny-szczegół-stack'); } } });
    servers.push(api);
    const r = await api.get('/api/geocode', { q: 'Złota 44, Warszawa' });
    assert.equal(r.status, 500);
    assert.deepEqual(Object.keys(r.body), ['error']);
    assert.doesNotMatch(r.body.error, /tajny|stack|Error/);
  });
});

describe('geokoder – funkcje pomocnicze', () => {
  test('toUugAddress: kolejność „Miejscowość, Ulica Numer”', () => {
    const cases = {
      'ul. Złota 44, Warszawa': 'Warszawa, ul. Złota 44',
      'Złota 44, 00-120 Warszawa': 'Warszawa, Złota 44',
      'Złota 44 Warszawa': 'Warszawa, Złota 44',
      'ul. Złota 44 00-120 Warszawa': 'Warszawa, ul. Złota 44',
      'Warszawa, Złota 44': 'Warszawa, Złota 44',
      'Złota 44 m. 5, Warszawa': 'Warszawa, Złota 44',
      'Aleja 3 Maja 5, Kraków': 'Kraków, Aleja 3 Maja 5',
      'Królewskie Brzeziny 13': 'Królewskie Brzeziny 13',
      'Warszawa, Zło': 'Warszawa, Zło',
      Marki: 'Marki',
    };
    for (const [input, expected] of Object.entries(cases)) assert.equal(toUugAddress(input), expected, input);
  });

  test('puwg1992ToWgs84 zgodne z PostGIS ST_Transform (< 1 cm)', () => {
    // [x (easting), y (northing), lon, lat] – referencja z PostGIS 3.4 / PROJ 7
    const ref = [
      [636720.03, 486891.89, 21.0025622323, 52.2310753715],
      [567231.47, 244363.25, 19.9396202492, 50.0627258466],
      [210000, 600000, 14.6576102478, 53.1860139926],
      [850000, 300000, 23.933785405, 50.4623864184],
      [500000, 400000, 19.0, 51.4665689405],
    ];
    for (const [x, y, lon, lat] of ref) {
      const p = puwg1992ToWgs84(x, y);
      assert.ok(near(p.lat, lat, 1e-7) && near(p.lon, lon, 1e-7), `${x},${y} -> ${p.lat},${p.lon}`);
    }
  });

  test('parseUugResponse: współrzędne już w stopniach, brak współrzędnych, punkt poza Polską', () => {
    const items = parseUugResponse({
      type: 'address',
      results: {
        1: { ...UUG_ZLOTA_44.results[1], x: '21.0025622322925', y: '52.2310753714615' },
        2: { ...UUG_ZLOTA_44.results[1], number: '46', x: null, y: null, geometry_wkt: 'POINT(636700 486880)' },
        3: { ...UUG_ZLOTA_44.results[1], number: '48', x: null, y: null, geometry_wkt: null },
        4: { ...UUG_ZLOTA_44.results[1], number: '50', x: '0', y: '0' },
      },
    });
    assert.deepEqual(items.map((i) => i.label), ['ul. Złota 44, 00-120 Warszawa', 'ul. Złota 46, 00-120 Warszawa']);
    assert.ok(near(items[0].lat, 52.231075) && near(items[0].lon, 21.002562));
  });

  test('etykiety: skróty ulic, adres bez ulicy, Nominatim', () => {
    assert.equal(shortStreet('ulica Złota'), 'ul. Złota');
    assert.equal(shortStreet('Aleje Jerozolimskie'), 'al. Jerozolimskie');
    assert.equal(shortStreet('plac Defilad'), 'pl. Defilad');
    assert.equal(shortStreet('Rynek Główny'), 'Rynek Główny');

    const [village] = parseUugResponse({
      type: 'address',
      results: { 1: { city: 'Królewskie Brzeziny', citypart: null, street: null, number: '13', code: '05-074',
        jednostka: '{Polska,mazowieckie,miński,Halinów}', x: '657867.24', y: '487185.72' } },
    });
    assert.equal(village.label, 'Królewskie Brzeziny 13, 05-074 Królewskie Brzeziny, gm. Halinów');

    assert.equal(nominatimLabel('Bar X, 10/16, Marszałkowska, Warszawa, województwo mazowieckie, 00-590, Polska'),
      'Bar X, Marszałkowska 10/16, Warszawa, 00-590');
  });
});
