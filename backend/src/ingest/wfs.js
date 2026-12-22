// Klient WFS 2.0.0 usługi RCN (GUGiK, MapServer).
//
// Zasady wynikające z zachowania serwera:
//  - tylko GML 3.2 i tylko EPSG:2180 (osie N, E – patrz config.js),
//  - filtr FES 2.0 w parametrze FILTER zapytania GET; KAŻDY znak spoza ASCII w filtrze = HTTP 500,
//    więc filtr sprawdzamy przed wysłaniem; BBOX musi być wewnątrz filtra (fes:BBOX na GEOMETRIA),
//  - stronicowanie: RESULTTYPE=hits (numberMatched), potem COUNT + STARTINDEX + SORTBY=gid ASC;
//    linku `next` NIE używamy (bywa błędny),
//  - błędy przetwarzania serwer zgłasza jako ows:ExceptionReport (także z kodem HTTP 403).
import { WFS_URL, SRS_NAME, LAYERS, DEFAULTS } from './config.js';
import { parseHits, parseFeatureCollection, exceptionFromXml, WfsExceptionError } from './gml.js';

const FES_NS = 'http://www.opengis.net/fes/2.0';
const GML_NS = 'http://www.opengis.net/gml/3.2';

export function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Sprawdza, czy data ma format RRRR-MM-DD i jest prawdziwą datą kalendarzową. */
export function isValidIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function fmtCoord(v) {
  // bez notacji wykładniczej, maks. 3 miejsca po przecinku (mm)
  return String(Math.round(Number(v) * 1000) / 1000);
}

const propEq = (prop, value) =>
  `<fes:PropertyIsEqualTo><fes:ValueReference>${prop}</fes:ValueReference>` +
  `<fes:Literal>${escapeXml(value)}</fes:Literal></fes:PropertyIsEqualTo>`;

/**
 * Buduje filtr FES 2.0 (tekst XML, tylko ASCII).
 *
 * @param {object}   o
 * @param {{minN,minE,maxN,maxE}} [o.bbox]  prostokąt w EPSG:2180 (N = northing, E = easting)
 * @param {string}   [o.from]          DOK_DATA >= from (RRRR-MM-DD)
 * @param {string}   [o.to]            DOK_DATA <= to   (RRRR-MM-DD)
 * @param {string}   [o.teryt]         TERYT = kod powiatu (4 cyfry)
 * @param {string[]} [o.propertyKinds] NIER_RODZAJ = jedna z wartości
 */
export function buildFilter({ bbox, from, to, teryt, propertyKinds } = {}) {
  const parts = [];
  if (bbox) {
    const { minN, minE, maxN, maxE } = bbox;
    if (![minN, minE, maxN, maxE].every(Number.isFinite) || minN >= maxN || minE >= maxE) {
      throw new Error(`Niepoprawny bbox: ${JSON.stringify(bbox)}`);
    }
    // Kolejność osi w EPSG:2180 (WFS 2.0.0): northing, easting
    parts.push(
      '<fes:BBOX><fes:ValueReference>GEOMETRIA</fes:ValueReference>' +
        `<gml:Envelope srsName="${SRS_NAME}">` +
        `<gml:lowerCorner>${fmtCoord(minN)} ${fmtCoord(minE)}</gml:lowerCorner>` +
        `<gml:upperCorner>${fmtCoord(maxN)} ${fmtCoord(maxE)}</gml:upperCorner>` +
        '</gml:Envelope></fes:BBOX>',
    );
  }
  for (const [op, date] of [
    ['PropertyIsGreaterThanOrEqualTo', from],
    ['PropertyIsLessThanOrEqualTo', to],
  ]) {
    if (date === undefined || date === null) continue;
    // niepoprawna data kalendarzowa (np. 2025-02-30) = wyjątek po stronie serwera
    if (!isValidIsoDate(date)) throw new Error(`Niepoprawna data: "${date}" (oczekiwano RRRR-MM-DD)`);
    parts.push(
      `<fes:${op}><fes:ValueReference>DOK_DATA</fes:ValueReference>` +
        `<fes:Literal>${date}</fes:Literal></fes:${op}>`,
    );
  }
  if (teryt) {
    if (!/^\d{4}$/.test(teryt)) throw new Error(`Niepoprawny kod TERYT powiatu: "${teryt}" (oczekiwano 4 cyfr)`);
    parts.push(propEq('TERYT', teryt));
  }
  if (propertyKinds && propertyKinds.length) {
    const eqs = propertyKinds.map((k) => propEq('NIER_RODZAJ', k));
    parts.push(eqs.length === 1 ? eqs[0] : `<fes:Or>${eqs.join('')}</fes:Or>`);
  }
  if (parts.length === 0) return null;
  const body = parts.length === 1 ? parts[0] : `<fes:And>${parts.join('')}</fes:And>`;
  const xml = `<fes:Filter xmlns:fes="${FES_NS}" xmlns:gml="${GML_NS}">${body}</fes:Filter>`;
  // eslint-disable-next-line no-control-regex
  if (/[^\x20-\x7e]/.test(xml)) {
    throw new Error('Filtr FES zawiera znaki spoza ASCII – serwer RCN odrzuca takie zapytania (HTTP 500)');
  }
  return xml;
}

/**
 * URL zapytania GetFeature.
 * @param {object} o
 * @param {string} o.layer       'lokale' | 'budynki' | 'dzialki'
 * @param {string} [o.filter]    filtr FES (z buildFilter)
 * @param {boolean} [o.hits]     true = RESULTTYPE=hits (tylko liczba obiektów)
 * @param {number} [o.count]     rozmiar strony
 * @param {number} [o.startIndex]
 */
export function buildGetFeatureUrl({ baseUrl = WFS_URL, layer, filter, hits = false, count, startIndex = 0 }) {
  const typeName = LAYERS[layer];
  if (!typeName) throw new Error(`Nieznana warstwa: ${layer}`);
  const params = new URLSearchParams({
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    TYPENAMES: typeName,
    SRSNAME: SRS_NAME,
  });
  if (hits) {
    params.set('RESULTTYPE', 'hits');
  } else {
    params.set('COUNT', String(count ?? DEFAULTS.pageSize));
    params.set('STARTINDEX', String(startIndex));
    params.set('SORTBY', 'gid ASC'); // deterministyczna kolejność stron
  }
  if (filter) params.set('FILTER', filter);
  const url = new URL(baseUrl);
  for (const [k, v] of params) url.searchParams.set(k, v);
  return url.toString();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** Czy błąd warto ponowić (sieć, timeout, 5xx, 429, przejściowy błąd przetwarzania serwera). */
export function isRetryable(err) {
  if (err instanceof WfsExceptionError) {
    // OperationProcessingFailed = zwykle błąd zapytania do bazy po stronie serwera (bywa przejściowy)
    return err.code === 'OperationProcessingFailed' || err.code === null || (err.status ?? 0) >= 500;
  }
  if (err instanceof HttpError) return err.status >= 500 || err.status === 429 || err.status === 408;
  return true; // błędy sieci, przerwane połączenia, timeouty, uszkodzony XML
}

/**
 * Pobiera tekst odpowiedzi z ponowieniami (wykładnicze opóźnienie + losowy rozrzut).
 * Rzuca ostatni błąd po wyczerpaniu prób.
 */
export async function fetchText(
  url,
  { timeoutMs = DEFAULTS.timeoutMs, retries = DEFAULTS.retries, baseDelayMs = DEFAULTS.retryBaseDelayMs, log, parse } = {},
) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Accept: 'application/gml+xml, text/xml, application/xml' },
      });
      const text = await res.text();
      const exc = exceptionFromXml(text, res.status);
      if (exc) throw exc;
      if (!res.ok) throw new HttpError(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`, res.status);
      // parsowanie wewnątrz pętli – uszkodzona (np. ucięta) odpowiedź też jest ponawiana
      return parse ? parse(text) : text;
    } catch (err) {
      lastErr = err;
      if (err?.name === 'TimeoutError') lastErr = new Error(`przekroczono limit czasu ${timeoutMs / 1000} s`);
      if (attempt === retries || !isRetryable(err)) break;
      const delay = baseDelayMs * 2 ** attempt * (0.75 + Math.random() * 0.5);
      log?.(`  ! ${lastErr.message} – ponowienie ${attempt + 1}/${retries} za ${(delay / 1000).toFixed(1)} s`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

/** Liczba obiektów pasujących do filtra (RESULTTYPE=hits). */
export async function fetchHits({ layer, filter, baseUrl, ...opts }) {
  const url = buildGetFeatureUrl({ baseUrl, layer, filter, hits: true });
  return fetchText(url, { ...opts, parse: parseHits });
}

/**
 * Pobiera wszystkie obiekty pasujące do filtra, strona po stronie.
 * Dla każdej strony wywołuje `onPage(features, { startIndex, total })` (może być async).
 * Zwraca { total, received }.
 */
export async function fetchAllPages({ layer, filter, total, pageSize = DEFAULTS.pageSize, baseUrl, onPage, ...opts }) {
  if (total === undefined) total = await fetchHits({ layer, filter, baseUrl, ...opts });
  let received = 0;
  for (let startIndex = 0; startIndex < total; startIndex += pageSize) {
    const url = buildGetFeatureUrl({ baseUrl, layer, filter, count: pageSize, startIndex });
    const page = await fetchText(url, { ...opts, parse: parseFeatureCollection });
    received += page.features.length;
    if (onPage) await onPage(page.features, { startIndex, total });
    if (page.features.length === 0) break; // zabezpieczenie przed pętlą bez końca
  }
  return { total, received };
}
