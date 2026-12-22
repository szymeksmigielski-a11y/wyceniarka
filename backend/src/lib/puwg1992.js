// Przeliczenie współrzędnych PUWG 1992 (EPSG:2180) -> WGS84 (EPSG:4326).
// EPSG:2180: odwzorowanie poprzeczne Mercatora na elipsoidzie GRS80,
// południk osiowy 19°E, k0 = 0.9993, FE = 500 000 m, FN = -5 300 000 m.
// Szereg Krügera (n^3) – błąd rzędu milimetrów w całej Polsce.
//
// Uwaga na kolejność osi: tu `easting` (x w UUG/PostGIS) i `northing` (y w UUG/PostGIS).

const A_AXIS = 6378137.0;
const F = 1 / 298.257222101; // GRS80
const K0 = 0.9993;
const LON0 = (19 * Math.PI) / 180;
const FE = 500000;
const FN = -5300000;

const n = F / (2 - F);
const n2 = n * n;
const n3 = n2 * n;
const A = (A_AXIS / (1 + n)) * (1 + n2 / 4 + (n2 * n2) / 64);
const BETA = [n / 2 - (2 * n2) / 3 + (37 * n3) / 96, n2 / 48 + n3 / 15, (17 * n3) / 480];
const DELTA = [2 * n - (2 * n2) / 3 - 2 * n3, (7 * n2) / 3 - (8 * n3) / 5, (56 * n3) / 15];

/**
 * @param {number} easting  x [m]
 * @param {number} northing y [m]
 * @returns {{ lat: number, lon: number }} stopnie dziesiętne
 */
export function puwg1992ToWgs84(easting, northing) {
  const xi = (northing - FN) / (K0 * A);
  const eta = (easting - FE) / (K0 * A);

  let xiP = xi;
  let etaP = eta;
  for (let j = 1; j <= 3; j += 1) {
    const b = BETA[j - 1];
    xiP -= b * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    etaP -= b * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }

  const chi = Math.asin(Math.sin(xiP) / Math.cosh(etaP)); // szerokość konforemna
  let phi = chi;
  for (let j = 1; j <= 3; j += 1) phi += DELTA[j - 1] * Math.sin(2 * j * chi);
  const lambda = LON0 + Math.atan2(Math.sinh(etaP), Math.cos(xiP));

  return { lat: (phi * 180) / Math.PI, lon: (lambda * 180) / Math.PI };
}
