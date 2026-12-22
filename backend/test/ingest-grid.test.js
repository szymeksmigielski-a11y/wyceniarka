// Testy siatki pobranych kwadratów (bez bazy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cellKey, cellRect, cellState, cellsInside, mergeCells, withoutFailed } from '../src/ingest/grid.js';
import { bboxSizeKm, checkAreaSize, checkInPoland, parseBbox } from '../src/lib/area.js';

test('cellsInside: tylko kwadraty w całości w prostokącie', () => {
  assert.deepEqual(cellsInside({ minN: 1000, minE: 5000, maxN: 3000, maxE: 6000 }), [{ tn: 1, te: 5 }, { tn: 2, te: 5 }]);
  assert.deepEqual(cellsInside({ minN: 1001, minE: 5000, maxN: 3999, maxE: 6000 }), [{ tn: 2, te: 5 }]);
  assert.deepEqual(cellsInside({ minN: 1100, minE: 5000, maxN: 1900, maxE: 6000 }), []);
});

test('mergeCells: prostokąty pokrywają dokładnie podane kwadraty, bez nakładek i sąsiadów', () => {
  // siatka 7 × 5 z dziurą i odstającym kwadratem
  const cells = [];
  for (let tn = 10; tn < 17; tn++) for (let te = 50; te < 55; te++) if (!(tn === 12 && te === 51)) cells.push({ tn, te });
  cells.push({ tn: 30, te: 90 });
  const rects = mergeCells(cells, 3);
  const covered = rects.flatMap(cellsInside).map(cellKey);
  assert.equal(new Set(covered).size, covered.length, 'nakładające się prostokąty');
  assert.deepEqual(covered.sort(), cells.map(cellKey).sort());
  assert.ok(rects.every((r) => r.maxN - r.minN <= 3000 && r.maxE - r.minE <= 3000));
  assert.ok(rects.length < cells.length / 2, `za mało scalone: ${rects.length}`);
  assert.deepEqual(mergeCells([]), []);
});

test('withoutFailed: odrzuca kwadraty z nieudanych prostokątów, sąsiadów zostawia', () => {
  const cells = [{ tn: 1, te: 1 }, { tn: 1, te: 2 }, { tn: 2, te: 1 }];
  assert.deepEqual(withoutFailed(cells, [cellRect({ tn: 1, te: 1 })]), [{ tn: 1, te: 2 }, { tn: 2, te: 1 }]);
});

test('cellState: brak, za krótki okres, nieaktualny, aktualny', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const opts = { from: '2021-01-01', maxAgeMs: 30 * 86_400_000, now };
  const cell = (from_date, day) => ({ from_date, fetched_at: new Date(`${day}T00:00:00Z`) });
  assert.equal(cellState({ from_date: null, fetched_at: null }, opts), 'missing');
  assert.equal(cellState(cell('2023-01-01', '2026-12-20'), opts), 'missing');
  assert.equal(cellState(cell('2021-01-01', '2026-11-01'), opts), 'stale');
  assert.equal(cellState(cell('2020-01-01', '2026-12-01'), opts), 'fresh');
});

test('obszar z mapy: rozmiar i limity', () => {
  const { width, height } = bboxSizeKm([21, 52, 21.05, 52.03]);
  assert.ok(Math.abs(width - 3.43) < 0.02 && Math.abs(height - 3.34) < 0.02, `${width} × ${height}`);
  assert.deepEqual(checkAreaSize([21, 52, 21.05, 52.03]), [21, 52, 21.05, 52.03]);
  assert.throws(() => checkAreaSize([21, 52, 21.1, 52.1]), /za duży/);
  assert.throws(() => checkAreaSize([21, 52, 21.2, 52.005]), /za duży/); // wąski, ale 13,7 km długości
  assert.deepEqual(parseBbox('21, 52,21.05,52.03'), [21, 52, 21.05, 52.03]);
  assert.throws(() => parseBbox('21,52,21.05'), /minLon,minLat/);
  assert.throws(() => checkInPoland([2.3, 48.8, 2.35, 48.85]), /poza Polską/);
});
