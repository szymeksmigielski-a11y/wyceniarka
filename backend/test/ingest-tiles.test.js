// Testy podziału na kafle, obszarów predefiniowanych i opcji CLI importu.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTiles, splitTile, parseBboxArg, normalizeBbox } from '../src/ingest/tiles.js';
import { AREAS, defaultFromDate, ALL_LAYERS, GRID_SIZE } from '../src/ingest/config.js';
import { parseCliArgs, UsageError } from '../src/ingest/options.js';

const area = (t) => (t.maxN - t.minN) * (t.maxE - t.minE);

test('makeTiles: siatka pokrywa obszar bez dziur i nakładek, ostatnie kafle przycięte', () => {
  const bbox = { minN: 1000, minE: 2000, maxN: 6000, maxE: 4500 };
  const tiles = makeTiles(bbox, 2000);
  assert.equal(tiles.length, 3 * 2); // N: 1000-3000-5000-6000, E: 2000-4000-4500
  assert.deepEqual(tiles[0], { minN: 1000, minE: 2000, maxN: 3000, maxE: 4000 });
  assert.deepEqual(tiles[tiles.length - 1], { minN: 5000, minE: 4000, maxN: 6000, maxE: 4500 });
  assert.equal(
    tiles.reduce((s, t) => s + area(t), 0),
    area(bbox),
  );
  for (const t of tiles) {
    assert.ok(t.minN >= bbox.minN && t.maxN <= bbox.maxN && t.minE >= bbox.minE && t.maxE <= bbox.maxE);
  }
  assert.equal(makeTiles(bbox, 100000).length, 1);
  assert.throws(() => makeTiles(bbox, 0), /rozmiar kafla/);
});

test('splitTile: 4 ćwiartki o łącznej powierzchni kafla', () => {
  const t = { minN: 0, minE: 0, maxN: 2000, maxE: 1000 };
  const parts = splitTile(t);
  assert.equal(parts.length, 4);
  assert.equal(
    parts.reduce((s, p) => s + area(p), 0),
    area(t),
  );
  assert.deepEqual(parts[3], { minN: 1000, minE: 500, maxN: 2000, maxE: 1000 });
});

test('parseBboxArg: N1,E1,N2,E2 w EPSG:2180, odrzuca stopnie i zamienione osie', () => {
  assert.deepEqual(parseBboxArg('487200,637700,486000,636500'), {
    minN: 486000,
    minE: 636500,
    maxN: 487200,
    maxE: 637700,
  });
  assert.throws(() => parseBboxArg('52.2,21.0,52.3,21.1'), /zasięgiem EPSG:2180/);
  assert.throws(() => parseBboxArg('486000,636500,487200'), /czterech liczb/);
  assert.throws(() => parseBboxArg('486000,636500,486000,637700'), /Niepoprawny prostokąt/);
  // E > 900 000 nie istnieje w Polsce – typowy objaw podania E,N zamiast N,E dla wschodu kraju
  assert.throws(() => parseBboxArg('700000,950000,701000,951000'), /zasięgiem/);
  assert.deepEqual(normalizeBbox({ minN: 2, minE: 1, maxN: 1, maxE: 2 }), { minN: 1, minE: 1, maxN: 2, maxE: 2 });
});

test('obszary predefiniowane zawierają centra miast (N, E w EPSG:2180)', () => {
  const inside = (b, n, e) => n > b.minN && n < b.maxN && e > b.minE && e < b.maxE;
  assert.ok(inside(AREAS.warszawa.bbox, 486600, 637100), 'Warszawa – Śródmieście');
  assert.ok(inside(AREAS.krakow.bbox, 244400, 566300), 'Kraków – Rynek Główny');
  assert.ok(!inside(AREAS.warszawa.bbox, 244400, 566300));
  // granice na siatce pobranych kwadratów – import oznacza cały obszar jako pobrany
  for (const { bbox } of Object.values(AREAS)) assert.ok(Object.values(bbox).every((v) => v % GRID_SIZE === 0));
});

test('defaultFromDate: 1 stycznia sprzed 5 lat', () => {
  assert.equal(defaultFromDate(new Date('2026-12-15T12:00:00Z')), '2021-01-01');
  assert.equal(defaultFromDate(new Date('2026-01-01T12:00:00Z'), 3), '2023-01-01');
});

test('parseCliArgs: --area z wartościami domyślnymi', () => {
  const o = parseCliArgs(['--area', 'warszawa']);
  assert.equal(o.areaLabel, 'warszawa');
  assert.equal(o.teryt, null);
  assert.deepEqual(o.bbox, AREAS.warszawa.bbox);
  assert.deepEqual(o.layers, ALL_LAYERS);
  assert.equal(o.from, defaultFromDate());
  assert.equal(o.to, null);
  assert.equal(o.tileSize, 2500);
  assert.ok(o.concurrency >= 1 && o.concurrency <= 4);
  assert.equal(o.fetchOnly, false);
  assert.equal(o.buildOnly, false);
});

test('parseCliArgs: --bbox, --area + --bbox, warstwy, kafel, równoległość', () => {
  const a = parseCliArgs(['--bbox', '486000,636500,487200,637700', '--layers', 'lokale, dzialki', '--tile', '1200']);
  assert.equal(a.teryt, null);
  assert.equal(a.areaLabel, 'bbox:486000,636500,487200,637700');
  assert.deepEqual(a.layers, ['lokale', 'dzialki']);
  assert.equal(a.tileSize, 1200);

  const b = parseCliArgs(['--area', 'Krakow', '--bbox', '243000,565000,245500,567500', '--concurrency', '4', '--fetch-only']);
  assert.equal(b.teryt, null);
  assert.equal(b.areaLabel, 'krakow:bbox:243000,565000,245500,567500');
  assert.equal(b.concurrency, 4);
  assert.equal(b.fetchOnly, true);

  const c = parseCliArgs(['--area', 'warszawa', '--from', '2024-01-01', '--to', '2024-06-30', '--teryt', '1412']);
  assert.equal(c.from, '2024-01-01');
  assert.equal(c.to, '2024-06-30');
  assert.equal(c.teryt, '1412');

  assert.deepEqual(parseCliArgs(['--build-only']), { fetchOnly: false, buildOnly: true });
  assert.deepEqual(parseCliArgs(['-h']), { help: true });
});

test('parseCliArgs: błędy użycia', () => {
  const bad = [
    [],
    ['--area', 'gdansk'],
    ['--area', 'warszawa', '--from', '2021-02-30'],
    ['--area', 'warszawa', '--from', '2024-01-01', '--to', '2023-01-01'],
    ['--area', 'warszawa', '--layers', 'lokale,powiaty'],
    ['--area', 'warszawa', '--tile', '10'],
    ['--area', 'warszawa', '--concurrency', '8'],
    ['--area', 'warszawa', '--teryt', '14'],
    ['--area', 'warszawa', '--fetch-only', '--build-only'],
    ['--build-only', '--area', 'warszawa'],
    ['--bbox', '52.2,21.0,52.3,21.1'],
    ['--nieznana'],
  ];
  for (const args of bad) {
    assert.throws(() => parseCliArgs(args), UsageError, `powinno odrzucić: ${args.join(' ')}`);
  }
});
