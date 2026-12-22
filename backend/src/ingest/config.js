// Konfiguracja importu danych z WFS Rejestru Cen Nieruchomości (GUGiK).
//
// UWAGA na kolejność osi: w WFS 2.0.0 dla EPSG:2180 serwer oczekuje (i zwraca)
// współrzędnych w kolejności NORTHING, EASTING (N, E) – zarówno w BBOX, jak i w gml:pos.
// Dlatego wszystkie prostokąty w tym pliku zapisujemy jawnie jako minN/minE/maxN/maxE.
// W PostGIS (WKT) obowiązuje odwrotnie: x = easting, y = northing.

/** Adres usługi WFS. Pusta zmienna środowiskowa (np. z docker-compose) = adres domyślny. */
export const WFS_URL = process.env.RCN_WFS_URL || 'https://mapy.geoportal.gov.pl/wss/service/rcn';

/** Jedyny układ, o który pytamy serwer (reprojekcja po stronie serwera nie działa poprawnie). */
export const SRS_NAME = 'urn:ogc:def:crs:EPSG::2180';
export const SRID = 2180;

/** Warstwy WFS obsługiwane przez import (nazwa w bazie -> nazwa typu w WFS). */
export const LAYERS = {
  lokale: 'ms:lokale',
  budynki: 'ms:budynki',
  dzialki: 'ms:dzialki',
};
export const ALL_LAYERS = Object.keys(LAYERS);

/**
 * Filtry rodzaju nieruchomości (NIER_RODZAJ) per warstwa.
 * Ta sama sprzedaż mieszkania pojawia się też w warstwach budynki i dzialki
 * (z NIER_RODZAJ = nieruchomoscLokalowa) – tych wierszy nie pobieramy.
 * null = bez filtra.
 */
export const LAYER_PROPERTY_KINDS = {
  lokale: null,
  budynki: ['nieruchomoscGruntowaZabudowana', 'nieruchomoscBudynkowa'],
  dzialki: ['nieruchomoscGruntowaNiezabudowana'],
};

/** Bok kwadratu siatki, według której pamiętamy pobrane obszary (metry, EPSG:2180). */
export const GRID_SIZE = 1000;

/** Po ilu dniach dane kwadratu uznajemy za nieaktualne (pokazujemy je i odświeżamy w tle). */
export const MAX_AGE_DAYS = Number(process.env.RCN_MAX_AGE_DAYS) || 30;

export const DEFAULTS = {
  pageSize: 1000, // COUNT w GetFeature
  concurrency: 3, // ile zapytań do WFS jednocześnie (grzecznie: maks. 4)
  maxConcurrency: 4,
  tileSize: 2500, // bok kafla w metrach (EPSG:2180)
  minTileSize: 300, // poniżej tego nie dzielimy już kafla
  maxHitsPerTile: 10000, // gdy kafel ma więcej obiektów – dzielimy go na 4 (małe offsety = szybsze strony)
  timeoutMs: 120_000, // limit czasu jednego zapytania HTTP
  retries: 5, // liczba ponowień po błędzie (łącznie retries + 1 prób)
  retryBaseDelayMs: 1000, // opóźnienie 1. ponowienia; dalej rośnie wykładniczo (x2) + losowy rozrzut
  dbBatchSize: 500, // ile wierszy w jednym INSERT do rcn_raw
  yearsBack: 5, // domyślne --from = 1 stycznia (bieżący rok - yearsBack)
};

/**
 * Predefiniowane obszary. bbox w EPSG:2180 (N = northing, E = easting).
 *
 * Prostokąty wyliczone w PostGIS z zasięgów WGS84 (z zapasem ok. 0,005–0,01°) jako obwiednia
 * zagęszczonego prostokąta po ST_Transform(…, 2180), zaokrąglona na zewnątrz do pełnych kilometrów
 * (czyli do siatki pobranych kwadratów, GRID_SIZE):
 *   Warszawa: lon 20.84–21.28, lat 52.09–52.375  ->  N 470000–504000, E 625000–657000
 *   Kraków:   lon 19.78–20.225, lat 49.96–50.13  ->  N 232000–253000, E 555000–588000
 * Pobieramy wszystko, co leży w prostokącie, także z sąsiednich gmin – inaczej kwadraty na granicy miasta
 * byłyby niekompletne i nie można by ich uznać za pobrane.
 */
export const AREAS = {
  warszawa: {
    name: 'Warszawa',
    bbox: { minN: 470000, minE: 625000, maxN: 504000, maxE: 657000 },
  },
  krakow: {
    name: 'Kraków',
    bbox: { minN: 232000, minE: 555000, maxN: 253000, maxE: 588000 },
  },
};

/** Domyślna data początkowa: 1 stycznia sprzed `yearsBack` lat (np. 2021-01-01 w 2026 r.). */
export function defaultFromDate(today = new Date(), yearsBack = DEFAULTS.yearsBack) {
  return `${today.getFullYear() - yearsBack}-01-01`;
}
