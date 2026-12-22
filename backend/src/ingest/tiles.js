// Podział obszaru (EPSG:2180, osie N/E) na kafle.
// Kafle trzymają małe offsety STARTINDEX (głębokie strony WFS są wolniejsze) i pozwalają
// pobierać równolegle. Obiekty leżące na granicy kafli przychodzą dwukrotnie – to nie problem,
// bo zapis do rcn_raw jest upsertem po (layer, gid).

/** Sprawdza i normalizuje prostokąt { minN, minE, maxN, maxE }. */
export function normalizeBbox(b) {
  const minN = Math.min(b.minN, b.maxN);
  const maxN = Math.max(b.minN, b.maxN);
  const minE = Math.min(b.minE, b.maxE);
  const maxE = Math.max(b.minE, b.maxE);
  if (![minN, minE, maxN, maxE].every(Number.isFinite) || minN === maxN || minE === maxE) {
    throw new Error(`Niepoprawny prostokąt: ${JSON.stringify(b)}`);
  }
  return { minN, minE, maxN, maxE };
}

/**
 * Parsuje tekst 'N1,E1,N2,E2' (EPSG:2180) z linii poleceń.
 * Sprawdza też, czy wartości są w zasięgu układu 1992 dla Polski (wykrywa zamienione osie
 * albo współrzędne w stopniach).
 */
export function parseBboxArg(text) {
  const parts = String(text).split(',').map((s) => Number(s.trim()));
  if (parts.length !== 4 || !parts.every(Number.isFinite)) {
    throw new Error(`--bbox: oczekiwano czterech liczb "N1,E1,N2,E2", otrzymano "${text}"`);
  }
  const [n1, e1, n2, e2] = parts;
  const bbox = normalizeBbox({ minN: n1, minE: e1, maxN: n2, maxE: e2 });
  // EPSG:2180 dla Polski: northing ok. 120 000–800 000, easting ok. 140 000–900 000
  if (bbox.minN < 100000 || bbox.maxN > 820000 || bbox.minE < 100000 || bbox.maxE > 900000) {
    throw new Error(
      `--bbox: współrzędne poza zasięgiem EPSG:2180 dla Polski (oczekiwano N 100000–820000, E 100000–900000): "${text}"`,
    );
  }
  return bbox;
}

/**
 * Dzieli prostokąt na siatkę kafli o boku `size` metrów (ostatni wiersz/kolumna przycięte do granicy).
 * Kolejność: wierszami od południa (minN), w wierszu od zachodu (minE).
 */
export function makeTiles(bbox, size) {
  const b = normalizeBbox(bbox);
  if (!(size > 0)) throw new Error(`Niepoprawny rozmiar kafla: ${size}`);
  const tiles = [];
  for (let n = b.minN; n < b.maxN; n += size) {
    for (let e = b.minE; e < b.maxE; e += size) {
      tiles.push({ minN: n, minE: e, maxN: Math.min(n + size, b.maxN), maxE: Math.min(e + size, b.maxE) });
    }
  }
  return tiles;
}

/** Dzieli kafel na 4 ćwiartki (gdy ma za dużo obiektów). */
export function splitTile(t) {
  const midN = (t.minN + t.maxN) / 2;
  const midE = (t.minE + t.maxE) / 2;
  return [
    { minN: t.minN, minE: t.minE, maxN: midN, maxE: midE },
    { minN: t.minN, minE: midE, maxN: midN, maxE: t.maxE },
    { minN: midN, minE: t.minE, maxN: t.maxN, maxE: midE },
    { minN: midN, minE: midE, maxN: t.maxN, maxE: t.maxE },
  ];
}

/** Krótki opis kafla do logów, np. 'N 486000–488500, E 636000–638500'. */
export function tileLabel(t) {
  const r = (v) => Math.round(v);
  return `N ${r(t.minN)}–${r(t.maxN)}, E ${r(t.minE)}–${r(t.maxE)}`;
}
