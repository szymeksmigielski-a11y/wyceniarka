// Geokodowanie adresów: GUGiK UUG (Uniwersalna Usługa Geokodowania), awaryjnie Nominatim (OSM).
//
// UUG:  GET https://services.gugik.gov.pl/uug/?request=GetAddress&address=<Miejscowość, Ulica Numer>
//       -> JSON { type: 'address'|'street'|'city', results: { "1": {...}, "2": {...} } | null }
//       Współrzędne x/y w EPSG:2180 (x = easting, y = northing) – przeliczamy na WGS84.
//       Domyślnie exact_number=1 (numer musi się zgadzać dokładnie); przy braku wyników
//       ponawiamy z exact_number=0 (np. "Marszałkowska 10" -> "Marszałkowska 10/16").
// Nominatim: GET /search?format=jsonv2&countrycodes=pl&limit=5&q=<zapytanie>, max 1 zapytanie/s.
//
// Do usług wysyłamy wyłącznie treść zapytania użytkownika (ew. z przestawionymi członami adresu).

import { HttpError } from './errors.js';
import { puwg1992ToWgs84 } from './puwg1992.js';
import { TtlCache } from './ttl-cache.js';

export const UUG_URL = 'https://services.gugik.gov.pl/uug/';
export const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
export const USER_AGENT = 'wyceniarka-dev/0.1';
export const MAX_RESULTS = 5;

export const GEOCODER_UNAVAILABLE =
  'Usługa wyszukiwania adresów jest chwilowo niedostępna. Spróbuj ponownie za chwilę albo kliknij punkt na mapie.';

class UpstreamError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'UpstreamError';
  }
}

// ---------------------------------------------------------------------------
// Przygotowanie zapytania
// ---------------------------------------------------------------------------

const POSTCODE_RE = /\b\d{2}-\d{3}\b/g;
// numer lokalu na końcu członu: "Złota 44 m. 5", "Złota 44 lok. 5"
const FLAT_RE = /\s+(?:m\.?|lok\.?|lokal|mieszk\.?)\s*\d+\s*[a-z]?$/iu;

export function normalizeQuery(q) {
  return String(q ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .trim();
}

const hasDigit = (s) => /\d/.test(s);
const stripPostcode = (s) => s.replace(POSTCODE_RE, ' ').replace(/\s+/g, ' ').trim();
const isLocality = (s) => /\p{L}/u.test(s) && !hasDigit(stripPostcode(s));

/**
 * UUG oczekuje postaci "Miejscowość, Ulica Numer". Użytkownicy częściej piszą odwrotnie
 * ("ul. Złota 44, 00-120 Warszawa", "Złota 44 Warszawa") – przestawiamy człony.
 */
export function toUugAddress(q) {
  const parts = normalizeQuery(q).split(', ').map((p) => p.replace(FLAT_RE, '').trim()).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length >= 2) {
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (hasDigit(stripPostcode(first)) && isLocality(last)) return `${stripPostcode(last)}, ${first}`;
    return parts.join(', ');
  }
  const m = /^(.*\D\s\d+\p{L}?(?:\/\d+\p{L}?)?)\s+(?:\d{2}-\d{3}\s+)?(\p{L}[\p{L}\s.-]*)$/u.exec(parts[0]);
  if (m) return `${m[2].trim()}, ${m[1].trim()}`;
  return parts[0];
}

// ---------------------------------------------------------------------------
// Mapowanie odpowiedzi UUG
// ---------------------------------------------------------------------------

const STREET_PREFIXES = [
  [/^ulica\s+/i, 'ul. '],
  [/^aleje\s+/i, 'al. '],
  [/^aleja\s+/i, 'al. '],
  [/^plac\s+/i, 'pl. '],
  [/^osiedle\s+/i, 'os. '],
];

export function shortStreet(street) {
  if (!street) return null;
  let s = String(street).trim();
  for (const [re, short] of STREET_PREFIXES) s = s.replace(re, short);
  return s || null;
}

const clean = (v) => (v === null || v === undefined ? null : String(v).trim() || null);

/** "{Polska,mazowieckie,miński,Halinów}" -> { voivodeship, county, commune } */
function parseJednostka(j) {
  const m = /^\{(.*)\}$/.exec(String(j ?? '').trim());
  if (!m) return null;
  const parts = m[1].split(',').map((s) => s.replace(/^"|"$/g, '').trim());
  if (parts.length !== 4 || parts[0] !== 'Polska') return null;
  return { voivodeship: parts[1], county: parts[2], commune: parts[3] };
}

const inPoland = ({ lat, lon }) => lat > 48.5 && lat < 55.2 && lon > 13.8 && lon < 24.5;

/** Współrzędne wyniku UUG -> WGS84. Domyślnie EPSG:2180; gdy wyglądają na stopnie – bierzemy wprost. */
export function uugCoords(r) {
  let x = Number(r?.x);
  let y = Number(r?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || r?.x === null || r?.y === null) {
    const m = /^\s*POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i.exec(String(r?.geometry_wkt ?? ''));
    if (!m) return null;
    x = Number(m[1]);
    y = Number(m[2]);
  }
  const p = Math.abs(x) <= 180 && Math.abs(y) <= 90 ? { lat: y, lon: x } : puwg1992ToWgs84(x, y);
  if (!inPoland(p)) return null;
  return { lat: Math.round(p.lat * 1e6) / 1e6, lon: Math.round(p.lon * 1e6) / 1e6 };
}

function addressLabel(r) {
  const city = clean(r.city);
  const part = clean(r.citypart);
  const street = shortStreet(r.street);
  const line1 = [street ?? part ?? city, clean(r.number)].filter(Boolean).join(' ');
  let line2 = [clean(r.code), city].filter(Boolean).join(' ');
  if (street && part && part !== city) line2 += ` (${part})`;
  const labelParts = [line1, line2].filter(Boolean);
  const j = parseJednostka(r.jednostka);
  if (j?.commune && city && j.commune !== city) labelParts.push(`gm. ${j.commune}`);
  return labelParts.join(', ');
}

function streetLabel(r) {
  return [shortStreet(r.street), clean(r.city)].filter(Boolean).join(', ');
}

function cityLabel(r) {
  const city = clean(r.city);
  const j = parseJednostka(r.jednostka);
  const commune = clean(r.commune) ?? j?.commune;
  const voiv = clean(r.voivodeship) ?? j?.voivodeship;
  const parts = [city];
  if (commune && commune !== city) parts.push(`gm. ${commune}`);
  if (voiv) parts.push(`woj. ${voiv}`);
  return parts.filter(Boolean).join(', ');
}

/** Odpowiedź UUG -> [{ label, lat, lon }] */
export function parseUugResponse(body) {
  if (!body || typeof body !== 'object') return [];
  const raw = body.results;
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === 'object') list = Object.values(raw);

  const kind = body.type;
  let items = list
    .filter((r) => r && typeof r === 'object')
    .map((r) => {
      const coords = uugCoords(r);
      if (!coords) return null;
      let label;
      if (kind === 'street') label = streetLabel(r);
      else if (kind === 'city') label = cityLabel(r);
      else label = addressLabel(r);
      if (!label) return null;
      // miasta na prawach powiatu (np. Warszawa) przed wsiami o tej samej nazwie
      const main = kind === 'city' && (clean(r.county) === clean(r.city) || clean(r.commune) === clean(r.city));
      return { label, lat: coords.lat, lon: coords.lon, main };
    })
    .filter(Boolean);
  if (kind === 'city') items = [...items.filter((i) => i.main), ...items.filter((i) => !i.main)];
  return items.map(({ label, lat, lon }) => ({ label, lat, lon }));
}

// ---------------------------------------------------------------------------
// Mapowanie odpowiedzi Nominatim
// ---------------------------------------------------------------------------

const HOUSE_NO_RE = /^\d+\p{L}?(?:\/\d+\p{L}?)?$/u;

/** "10/16, Marszałkowska, Śródmieście, Warszawa, województwo mazowieckie, 00-590, Polska"
 *  -> "Marszałkowska 10/16, Śródmieście, Warszawa, 00-590" */
export function nominatimLabel(displayName) {
  let parts = String(displayName ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  parts = parts.filter((p) => p !== 'Polska' && !/^województwo\s/i.test(p));
  const i = parts.findIndex((p, idx) => idx < 3 && HOUSE_NO_RE.test(p));
  if (i >= 0 && parts[i + 1] && !/^\d/.test(parts[i + 1])) {
    parts.splice(i, 2, `${parts[i + 1]} ${parts[i]}`);
  }
  return parts.join(', ');
}

export function parseNominatimResponse(body) {
  if (!Array.isArray(body)) return [];
  return body
    .map((r) => {
      const lat = Number(r?.lat);
      const lon = Number(r?.lon);
      const label = nominatimLabel(r?.display_name);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !label) return null;
      return { label, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
    })
    .filter(Boolean);
}

// ---------------------------------------------------------------------------

function distanceM(a, b) {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Usuwa duplikaty (ta sama etykieta albo – opcjonalnie – punkt bliżej niż minDistanceM od wcześniejszego). */
export function dedupe(results, minDistanceM = 0) {
  const out = [];
  const seen = new Set();
  for (const r of results) {
    const key = r.label.toLowerCase();
    if (seen.has(key)) continue;
    if (minDistanceM > 0 && out.some((o) => distanceM(o, r) < minDistanceM)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetch]  wstrzykiwany fetch (testy)
 */
export function createGeocoder(opts = {}) {
  const {
    fetch: fetchImpl = globalThis.fetch,
    uugUrl = UUG_URL,
    nominatimUrl = NOMINATIM_URL,
    timeoutMs = 8000,
    cacheTtlMs = 6 * 60 * 60 * 1000,
    emptyCacheTtlMs = 10 * 60 * 1000,
    cacheSize = 500,
    nominatimMinIntervalMs = 1100, // polityka Nominatim: max 1 zapytanie/s
    nominatimMaxWaitMs = 3000,
    now = Date.now,
    log = (msg) => console.warn(msg),
  } = opts;

  const cache = new TtlCache({ maxEntries: cacheSize, ttlMs: cacheTtlMs, now });
  const inflight = new Map();
  let nominatimNextSlot = 0;

  async function getJson(url, headers, timeout) {
    let res;
    try {
      res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(Math.max(250, timeout)) });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'przekroczony czas oczekiwania' : err?.message;
      throw new UpstreamError(`${url.host}: ${reason}`, { cause: err });
    }
    if (!res.ok) throw new UpstreamError(`${url.host}: HTTP ${res.status}`);
    let text;
    try {
      text = await res.text();
    } catch (err) {
      throw new UpstreamError(`${url.host}: błąd odczytu odpowiedzi`, { cause: err });
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new UpstreamError(`${url.host}: odpowiedź nie jest JSON-em (${text.slice(0, 60).trim()})`);
    }
  }

  function uugRequest(address, exact, deadline) {
    const url = new URL(uugUrl);
    url.searchParams.set('request', 'GetAddress');
    url.searchParams.set('address', address);
    if (!exact) url.searchParams.set('exact_number', '0');
    return getJson(url, { 'User-Agent': USER_AGENT, Accept: 'application/json' }, deadline - now());
  }

  async function searchUug(q) {
    const deadline = now() + timeoutMs; // wspólny budżet czasu na oba zapytania do UUG
    const address = toUugAddress(q);
    if (!address) return [];
    const body = await uugRequest(address, true, deadline);
    const items = parseUugResponse(body);
    if (items.length > 0 || body?.type !== 'address') return items;
    // numer nie musi się zgadzać dokładnie – UUG sortuje wyniki wg trafności
    return parseUugResponse(await uugRequest(address, false, deadline));
  }

  async function nominatimTurn() {
    const t = now();
    const wait = Math.max(0, nominatimNextSlot - t);
    if (wait > nominatimMaxWaitMs) throw new UpstreamError('nominatim: zbyt wiele zapytań naraz');
    nominatimNextSlot = Math.max(t, nominatimNextSlot) + nominatimMinIntervalMs;
    if (wait > 0) await sleep(wait);
  }

  async function searchNominatim(q) {
    await nominatimTurn();
    const url = new URL(nominatimUrl);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('countrycodes', 'pl');
    url.searchParams.set('limit', String(MAX_RESULTS));
    url.searchParams.set('q', q);
    const body = await getJson(url, { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Language': 'pl' }, timeoutMs);
    return dedupe(parseNominatimResponse(body), 30);
  }

  async function lookup(q, key, fallback) {
    let failed = 0;
    let results = [];
    let source = 'uug';
    try {
      results = dedupe(await searchUug(q));
    } catch (err) {
      failed += 1;
      log(`geocode: UUG niedostępne (${err.message})`);
    }
    if (!fallback) {
      // tryb podpowiedzi: polityka Nominatim zabrania autouzupełniania, więc tylko UUG
      if (failed === 1) throw new HttpError(502, GEOCODER_UNAVAILABLE);
      const value = { results: results.slice(0, MAX_RESULTS), source: results.length ? source : 'none' };
      cache.set(key, value, value.results.length ? cacheTtlMs : emptyCacheTtlMs);
      return value;
    }
    if (results.length === 0) {
      source = 'nominatim';
      try {
        results = await searchNominatim(q);
      } catch (err) {
        failed += 1;
        log(`geocode: Nominatim niedostępny (${err.message})`);
      }
    }
    if (failed === 2) throw new HttpError(502, GEOCODER_UNAVAILABLE);
    const value = { results: results.slice(0, MAX_RESULTS), source: results.length ? source : 'none' };
    // wyniki przy częściowej awarii nie trafiają do cache
    if (failed === 0) cache.set(key, value, value.results.length ? cacheTtlMs : emptyCacheTtlMs);
    return value;
  }

  /** @returns {Promise<{ results: {label:string, lat:number, lon:number}[], source: string }>} */
  // opts.fallback = false -> tylko UUG (podpowiedzi przy wpisywaniu, bez Nominatim)
  async function search(rawQuery, { fallback = true } = {}) {
    const q = normalizeQuery(rawQuery);
    const key = `${fallback ? 'full' : 'suggest'}:${q.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit) return { ...hit, cached: true };
    if (inflight.has(key)) return inflight.get(key);
    const p = lookup(q, key, fallback).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  return { search, cache };
}
