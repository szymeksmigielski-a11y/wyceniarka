// Testy klienta WFS: budowa filtra FES, URL-e, ponowienia i stronicowanie (lokalny serwer HTTP).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import {
  buildFilter,
  buildGetFeatureUrl,
  fetchText,
  fetchHits,
  fetchAllPages,
  isRetryable,
  isValidIsoDate,
  HttpError,
} from '../src/ingest/wfs.js';
import { WfsExceptionError, parseXml } from '../src/ingest/gml.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const BBOX = { minN: 486000, minE: 636500, maxN: 487200, maxE: 637700 };

test('buildFilter: BBOX w kolejności N E, data, TERYT, NIER_RODZAJ', () => {
  const f = buildFilter({
    bbox: BBOX,
    from: '2021-01-01',
    teryt: '1465',
    propertyKinds: ['nieruchomoscGruntowaZabudowana', 'nieruchomoscBudynkowa'],
  });
  assert.match(f, /^<fes:Filter xmlns:fes="http:\/\/www\.opengis\.net\/fes\/2\.0" xmlns:gml="http:\/\/www\.opengis\.net\/gml\/3\.2">/);
  assert.match(f, /<fes:ValueReference>GEOMETRIA<\/fes:ValueReference>/);
  assert.match(f, /srsName="urn:ogc:def:crs:EPSG::2180"/);
  // dolny róg: N=486000 E=636500 (northing pierwszy!)
  assert.match(f, /<gml:lowerCorner>486000 636500<\/gml:lowerCorner><gml:upperCorner>487200 637700<\/gml:upperCorner>/);
  assert.match(
    f,
    /<fes:PropertyIsGreaterThanOrEqualTo><fes:ValueReference>DOK_DATA<\/fes:ValueReference><fes:Literal>2021-01-01<\/fes:Literal>/,
  );
  assert.match(f, /<fes:PropertyIsEqualTo><fes:ValueReference>TERYT<\/fes:ValueReference><fes:Literal>1465<\/fes:Literal>/);
  assert.match(f, /<fes:Or>(<fes:PropertyIsEqualTo><fes:ValueReference>NIER_RODZAJ<\/fes:ValueReference>.*?){2}<\/fes:Or>/);
  assert.match(f, /^<fes:Filter[^>]*><fes:And>.*<\/fes:And><\/fes:Filter>$/);
  // poprawny XML, tylko ASCII
  assert.ok(parseXml(f).Filter.And);
  assert.ok(/^[\x20-\x7e]*$/.test(f));
});

test('buildFilter: pojedynczy warunek bez And, jeden rodzaj bez Or, brak warunków -> null', () => {
  const f = buildFilter({ propertyKinds: ['nieruchomoscGruntowaNiezabudowana'] });
  assert.ok(!f.includes('<fes:And>') && !f.includes('<fes:Or>'));
  assert.equal(buildFilter({}), null);
  const g = buildFilter({ from: '2024-01-01', to: '2024-12-31' });
  assert.match(g, /PropertyIsLessThanOrEqualTo><fes:ValueReference>DOK_DATA<\/fes:ValueReference><fes:Literal>2024-12-31/);
});

test('buildFilter: walidacja (data kalendarzowa, TERYT, bbox, znaki spoza ASCII)', () => {
  assert.throws(() => buildFilter({ from: '2025-02-30' }), /Niepoprawna data/);
  assert.throws(() => buildFilter({ from: '2025-1-1' }), /Niepoprawna data/);
  assert.throws(() => buildFilter({ teryt: '146' }), /TERYT/);
  assert.throws(() => buildFilter({ bbox: { minN: 2, minE: 1, maxN: 1, maxE: 2 } }), /bbox/);
  assert.throws(() => buildFilter({ propertyKinds: ['nieruchomośćLokalowa'] }), /ASCII/);
  // znaki specjalne XML są escapowane
  assert.match(buildFilter({ propertyKinds: ['a<b&c'] }), /a&lt;b&amp;c/);
});

test('isValidIsoDate', () => {
  assert.ok(isValidIsoDate('2024-02-29'));
  assert.ok(!isValidIsoDate('2023-02-29'));
  assert.ok(!isValidIsoDate('2023-13-01'));
  assert.ok(!isValidIsoDate('20230101'));
  assert.ok(!isValidIsoDate(null));
});

test('buildGetFeatureUrl: hits oraz strona z COUNT/STARTINDEX/SORTBY', () => {
  const filter = buildFilter({ bbox: BBOX });
  const hits = new URL(buildGetFeatureUrl({ baseUrl: 'https://example.test/wfs', layer: 'lokale', filter, hits: true }));
  assert.equal(hits.origin + hits.pathname, 'https://example.test/wfs');
  const hp = hits.searchParams;
  assert.equal(hp.get('SERVICE'), 'WFS');
  assert.equal(hp.get('VERSION'), '2.0.0');
  assert.equal(hp.get('REQUEST'), 'GetFeature');
  assert.equal(hp.get('TYPENAMES'), 'ms:lokale');
  assert.equal(hp.get('SRSNAME'), 'urn:ogc:def:crs:EPSG::2180');
  assert.equal(hp.get('RESULTTYPE'), 'hits');
  assert.equal(hp.get('COUNT'), null);
  assert.equal(hp.get('FILTER'), filter);
  assert.ok(!hits.searchParams.has('BBOX'), 'BBOX tylko wewnątrz filtra');

  const page = new URL(
    buildGetFeatureUrl({ baseUrl: 'https://example.test/wfs?language=pol', layer: 'dzialki', filter, count: 1000, startIndex: 3000 }),
  );
  const pp = page.searchParams;
  assert.equal(pp.get('language'), 'pol', 'istniejące parametry adresu zostają');
  assert.equal(pp.get('TYPENAMES'), 'ms:dzialki');
  assert.equal(pp.get('COUNT'), '1000');
  assert.equal(pp.get('STARTINDEX'), '3000');
  assert.equal(pp.get('SORTBY'), 'gid ASC');
  assert.equal(pp.get('RESULTTYPE'), null);
  assert.throws(() => buildGetFeatureUrl({ layer: 'powiaty' }), /Nieznana warstwa/);
});

test('isRetryable', () => {
  assert.ok(isRetryable(new Error('ECONNRESET')));
  assert.ok(isRetryable(new HttpError('x', 503)));
  assert.ok(isRetryable(new HttpError('x', 429)));
  assert.ok(!isRetryable(new HttpError('x', 400)));
  assert.ok(!isRetryable(new HttpError('x', 404)));
  assert.ok(isRetryable(new WfsExceptionError('x', { code: 'OperationProcessingFailed', status: 403 })));
  assert.ok(!isRetryable(new WfsExceptionError('x', { code: 'InvalidParameterValue', status: 400 })));
});

/** Lokalny serwer HTTP odtwarzający kolejne odpowiedzi; zapisuje parametry zapytań. */
async function withServer(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url.searchParams);
    handler(url.searchParams, res, requests.length);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/wfs`;
  try {
    return await fn(baseUrl, requests);
  } finally {
    server.close();
  }
}

const quick = { baseDelayMs: 1, retries: 3, timeoutMs: 5000 };

test('fetchText: ponawia po HTTP 500 i po przejściowym wyjątku OWS (403)', async () => {
  await withServer(
    (q, res, n) => {
      if (n === 1) return res.writeHead(500).end('błąd');
      if (n === 2) return res.writeHead(403, { 'Content-Type': 'text/xml' }).end(fixture('wfs_exception.xml'));
      res.writeHead(200, { 'Content-Type': 'text/xml' }).end(fixture('wfs_hits.xml'));
    },
    async (baseUrl, requests) => {
      const logs = [];
      const n = await fetchHits({ baseUrl, layer: 'lokale', filter: null, ...quick, log: (m) => logs.push(m) });
      assert.equal(n, 7404);
      assert.equal(requests.length, 3);
      assert.equal(logs.length, 2);
      assert.match(logs[0], /ponowienie 1\/3/);
    },
  );
});

test('fetchText: bez ponowień przy HTTP 400; po wyczerpaniu prób rzuca ostatni błąd', async () => {
  await withServer(
    (q, res) => res.writeHead(400).end('zły parametr'),
    async (baseUrl, requests) => {
      await assert.rejects(fetchText(baseUrl, quick), (err) => err instanceof HttpError && err.status === 400);
      assert.equal(requests.length, 1);
    },
  );
  await withServer(
    (q, res) => res.writeHead(502).end('bramka'),
    async (baseUrl, requests) => {
      await assert.rejects(fetchText(baseUrl, { ...quick, retries: 2 }), /HTTP 502/);
      assert.equal(requests.length, 3);
    },
  );
});

test('fetchText: limit czasu', async () => {
  await withServer(
    () => {}, // nigdy nie odpowiada
    async (baseUrl) => {
      await assert.rejects(fetchText(baseUrl, { retries: 0, timeoutMs: 100 }), /limit czasu/);
    },
  );
});

test('fetchAllPages: STARTINDEX co pageSize aż do liczby z hits, bez linku next', async () => {
  const page = fixture('wfs_lokale_waw.xml'); // 2 obiekty na stronę
  await withServer(
    (q, res) => res.writeHead(200, { 'Content-Type': 'text/xml' }).end(page),
    async (baseUrl, requests) => {
      const seen = [];
      const r = await fetchAllPages({
        baseUrl,
        layer: 'lokale',
        filter: buildFilter({ bbox: BBOX }),
        total: 5,
        pageSize: 2,
        ...quick,
        onPage: async (features, info) => seen.push([features.length, info.startIndex]),
      });
      assert.deepEqual(
        requests.map((q) => q.get('STARTINDEX')),
        ['0', '2', '4'],
      );
      assert.ok(requests.every((q) => q.get('COUNT') === '2' && q.get('SORTBY') === 'gid ASC'));
      assert.deepEqual(seen, [
        [2, 0],
        [2, 2],
        [2, 4],
      ]);
      assert.equal(r.received, 6);
    },
  );
});
