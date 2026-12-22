#!/usr/bin/env node
// Serwer deweloperski bez zależności: serwuje frontend/public i odpowiada fałszywymi
// danymi na /api/* w kształcie zgodnym z docs/API.md.
//
//   node frontend/dev/mock-api.mjs        -> http://localhost:5173
//
// Zmienne środowiskowe:
//   PORT=5173        port serwera
//   MOCK_DELAY=400   sztuczne opóźnienie odpowiedzi API (ms)
//   MOCK_EMPTY=1     udawaj pustą bazę (coverage.total = 0, brak transakcji)
//
// Ciekawe przypadki: pierwsze zapytanie o dane miejsce -> udawane pobieranie z paskiem postępu;
// punkt poza Warszawą -> 0 transakcji; zapytanie geokodera
// zawierające "brak" -> pusta lista; "blad" -> błąd 500.

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT) || 5173;
const DELAY = Number(process.env.MOCK_DELAY ?? 400);
const EMPTY = process.env.MOCK_EMPTY === '1';
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

// ---------------------------------------------------------------------------
// Narzędzia: deterministyczny generator liczb losowych, geometria, statystyka
// ---------------------------------------------------------------------------

function hashString(s) {
  let h = 2166136261;
  for (const ch of s) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rng) {
  const u = Math.max(rng(), 1e-12);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, d = 0) => Math.round(v * 10 ** d) / 10 ** d;

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function offset(lat, lon, distM, bearingRad) {
  const dLat = (distM * Math.cos(bearingRad)) / 111320;
  const dLon = (distM * Math.sin(bearingRad)) / (111320 * Math.cos((lat * Math.PI) / 180));
  return { lat: lat + dLat, lon: lon + dLon };
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const isoDate = (d) => d.toISOString().slice(0, 10);

function quarterOf(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  return `${y}-Q${Math.floor((m - 1) / 3) + 1}`;
}

// ---------------------------------------------------------------------------
// Fałszywe dane
// ---------------------------------------------------------------------------

const WARSAW_BBOX = [20.85, 52.10, 21.27, 52.37];
const CENTER = { lat: 52.2297, lon: 21.0122 };
const DAY = 86400000;

const STREETS = [
  'ul. Hoża', 'ul. Marszałkowska', 'ul. Puławska', 'ul. Grochowska', 'al. Jana Pawła II', 'ul. Wolska',
  'ul. Górczewska', 'ul. Targowa', 'ul. Mokotowska', 'ul. Świętokrzyska', 'ul. Kondratowicza',
  'ul. Rakowiecka', 'ul. Racławicka', 'ul. Bielańska', 'ul. Słowackiego', 'ul. Ostrobramska',
  'ul. Kasprowicza', 'ul. Sobieskiego', 'ul. Wilanowska', 'ul. Grójecka', 'ul. Odolańska', 'ul. Dobra',
];

const DISTRICTS = [
  { name: 'Śródmieście', lat: 52.2297, lon: 21.0122, pc: '00' },
  { name: 'Mokotów', lat: 52.1935, lon: 21.0353, pc: '02' },
  { name: 'Wola', lat: 52.2361, lon: 20.9710, pc: '01' },
  { name: 'Praga-Południe', lat: 52.2390, lon: 21.0820, pc: '03' },
  { name: 'Bielany', lat: 52.2850, lon: 20.9450, pc: '01' },
  { name: 'Ursynów', lat: 52.1500, lon: 21.0450, pc: '02' },
  { name: 'Bemowo', lat: 52.2540, lon: 20.9110, pc: '01' },
  { name: 'Targówek', lat: 52.2900, lon: 21.0500, pc: '03' },
  { name: 'Ochota', lat: 52.2160, lon: 20.9750, pc: '02' },
];

// transakcji na km² na rok
const PROFILE = {
  lokal: { rate: 7.5 },
  budynek: { rate: 2.5 },
  dzialka: { rate: 1.0 },
};

const inWarsaw = (lat, lon) =>
  lon >= WARSAW_BBOX[0] && lon <= WARSAW_BBOX[2] && lat >= WARSAW_BBOX[1] && lat <= WARSAW_BBOX[3];

function basePricePerM2(type, lat, lon) {
  const km = haversine(lat, lon, CENTER.lat, CENTER.lon) / 1000;
  if (type === 'lokal') return Math.max(11000, 23500 - 1100 * km);
  if (type === 'budynek') return Math.max(7000, 14500 - 550 * km);
  return Math.max(650, 4200 - 280 * km);
}

function referenceEnd() {
  // dane „aktualne” do ok. 3 tygodni wstecz
  const d = new Date(Date.now() - 21 * DAY);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Jedna fałszywa transakcja w danym miejscu. */
function makeTransaction(rng, id, type, lat, lon, date) {
  const end = referenceEnd();
  const ageYears = (end - date) / (365.25 * DAY);

  let area;
  let market = null;
  let rooms = null;
  let floor = null;
  let ppm2 = basePricePerM2(type, lat, lon) / 1.07 ** ageYears; // ok. 7% wzrostu rocznie

  if (type === 'lokal') {
    area = clamp(Math.exp(Math.log(52) + 0.35 * gauss(rng)), 18, 160);
    market = rng() < 0.35 ? 'pierwotny' : 'wtorny';
    if (market === 'pierwotny') ppm2 *= 1.08;
    if (area < 35) ppm2 *= 1.07;
    rooms = rng() < 0.1 ? null : area < 33 ? 1 : area < 50 ? 2 : area < 75 ? 3 : 4;
    floor = rng() < 0.15 ? null : Math.floor(rng() * 11);
  } else if (type === 'budynek') {
    area = clamp(Math.exp(Math.log(150) + 0.3 * gauss(rng)), 70, 400);
    market = rng() < 0.15 ? 'pierwotny' : 'wtorny';
  } else {
    area = clamp(Math.exp(Math.log(800) + 0.45 * gauss(rng)), 250, 3000);
  }

  ppm2 *= 1 + 0.11 * gauss(rng);
  ppm2 = Math.max(ppm2, type === 'dzialka' ? 200 : 3000);
  area = round(area, 1);
  const price = Math.round((area * ppm2) / 1000) * 1000;
  const street = pick(rng, STREETS);
  const no = 1 + Math.floor(rng() * 150);
  const address = rng() < 0.08
    ? null
    : `${street} ${no}${type === 'lokal' ? `/${1 + Math.floor(rng() * 60)}` : ''}, Warszawa`;

  return {
    id,
    date: isoDate(date),
    price,
    area_m2: area,
    price_per_m2: Math.round(price / area),
    market,
    rooms,
    floor,
    address,
    lat: round(lat, 6),
    lon: round(lon, 6),
  };
}

/**
 * „Wszechświat” transakcji wokół punktu: promień 5 km, 10 lat wstecz. Ziarno zależy tylko
 * od punktu i typu, więc zmiana promienia/okresu/powierzchni filtruje te same dane.
 */
function universe(lat, lon, type) {
  if (EMPTY || !inWarsaw(lat, lon)) return [];
  const seed = hashString(`${lat.toFixed(4)}|${lon.toFixed(4)}|${type}`);
  const rng = mulberry32(seed);
  const baseId = ((seed % 90000) + 10000) * 10000;
  const R = 5000;
  const years = 10;
  const n = Math.round(Math.PI * (R / 1000) ** 2 * years * PROFILE[type].rate);
  const end = referenceEnd().getTime();
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const dist = R * Math.sqrt(rng());
    const p = offset(lat, lon, dist, rng() * 2 * Math.PI);
    if (!inWarsaw(p.lat, p.lon)) continue;
    const date = new Date(end - Math.floor(rng() * years * 365.25) * DAY);
    const t = makeTransaction(rng, baseId + i, type, p.lat, p.lon, date);
    t.distance_m = Math.round(haversine(lat, lon, t.lat, t.lon));
    out.push(t);
  }
  return out;
}

function valuation(params) {
  const q = params.bbox
    ? { ...params, lat: (params.bbox[1] + params.bbox[3]) / 2, lon: (params.bbox[0] + params.bbox[2]) / 2 }
    : params;
  const inPlace = (t) => (q.bbox
    ? t.lon >= q.bbox[0] && t.lat >= q.bbox[1] && t.lon <= q.bbox[2] && t.lat <= q.bbox[3]
    : t.distance_m <= q.radius);
  const cutoff = isoDate(new Date(Date.now() - q.years * 365.25 * DAY));
  const all = universe(q.lat, q.lon, q.type).filter((t) =>
    inPlace(t)
    && t.date >= cutoff
    && (!q.market || t.market === q.market)
    && (q.area == null || (t.area_m2 >= q.area * 0.5 && t.area_m2 <= q.area * 1.5)));

  const count = all.length;
  const ppm = all.map((t) => t.price_per_m2).sort((a, b) => a - b);
  const dates = all.map((t) => t.date).sort();
  const stats = count === 0
    ? {
      count: 0, median_price_per_m2: null, p25_price_per_m2: null, p75_price_per_m2: null,
      mean_price_per_m2: null, min_date: null, max_date: null,
    }
    : {
      count,
      median_price_per_m2: Math.round(quantile(ppm, 0.5)),
      p25_price_per_m2: Math.round(quantile(ppm, 0.25)),
      p75_price_per_m2: Math.round(quantile(ppm, 0.75)),
      mean_price_per_m2: Math.round(ppm.reduce((s, v) => s + v, 0) / count),
      min_date: dates[0],
      max_date: dates[dates.length - 1],
    };

  const estimate = q.area != null && count >= 5
    ? {
      low: Math.round(q.area * stats.p25_price_per_m2),
      median: Math.round(q.area * stats.median_price_per_m2),
      high: Math.round(q.area * stats.p75_price_per_m2),
    }
    : null;

  const byQuarter = new Map();
  for (const t of all) {
    const k = quarterOf(t.date);
    if (!byQuarter.has(k)) byQuarter.set(k, []);
    byQuarter.get(k).push(t.price_per_m2);
  }
  const trend = [...byQuarter.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, vals]) => ({
      period,
      median_price_per_m2: Math.round(quantile(vals.sort((a, b) => a - b), 0.5)),
      count: vals.length,
    }));

  const transactions = [...all]
    .sort((a, b) => a.distance_m - b.distance_m)
    .slice(0, 200)
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((t) => (q.bbox ? { ...t, distance_m: null } : t));

  return {
    query: {
      lat: params.lat ?? null, lon: params.lon ?? null, radius: params.radius ?? null, bbox: params.bbox ?? null,
      type: q.type, years: q.years,
      area: q.area ?? null, market: q.market ?? null,
    },
    stats,
    estimate,
    trend,
    transactions,
  };
}

function geocodeResults(q) {
  const lower = q.toLowerCase();
  if (lower.includes('brak')) return [];
  const rng = mulberry32(hashString(lower));
  const prefixMatch = /^(ul\.|al\.|pl\.|os\.)\s*/i.exec(q);
  const prefix = prefixMatch ? prefixMatch[1].toLowerCase() : 'ul.';
  let name = q.replace(/^(ul\.|al\.|pl\.|os\.)\s*/i, '').split(',')[0].trim();
  const numMatch = /\s(\d+[a-z]?)\s*$/i.exec(name);
  name = name.replace(/\s\d+[a-z]?\s*$/i, '').trim();
  name = name.charAt(0).toUpperCase() + name.slice(1);
  const pool = [...DISTRICTS];
  const n = 2 + (hashString(lower) % 2);
  const results = [];
  for (let i = 0; i < n; i += 1) {
    const d = pool.splice(Math.floor(rng() * pool.length), 1)[0];
    const no = numMatch ? numMatch[1] : String(1 + Math.floor(rng() * 120));
    const p = offset(d.lat, d.lon, 300 + rng() * 1500, rng() * 2 * Math.PI);
    const pc = `${d.pc}-${String(Math.floor(rng() * 1000)).padStart(3, '0')}`;
    results.push({
      label: `${prefix} ${name} ${no}, ${pc} Warszawa (${d.name})`,
      lat: round(p.lat, 6),
      lon: round(p.lon, 6),
    });
  }
  return results;
}

function coverage() {
  if (EMPTY) return { total: 0, by_type: [], bbox: null, last_ingest: null };
  const end = isoDate(referenceEnd());
  const today = new Date();
  const lastIngest = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 4, 0, 0));
  const byType = [
    { type: 'lokal', count: 40112, min_date: '2019-01-02', max_date: end },
    { type: 'budynek', count: 5874, min_date: '2019-01-03', max_date: end },
    { type: 'dzialka', count: 2225, min_date: '2019-01-07', max_date: end },
  ];
  return {
    total: byType.reduce((s, t) => s + t.count, 0),
    by_type: byType,
    bbox: WARSAW_BBOX,
    last_ingest: lastIngest.toISOString().replace('.000Z', 'Z'),
  };
}

function transactionsInBbox(bbox, type, years, limit) {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const types = type ? [type] : ['lokal', 'budynek', 'dzialka'];
  const seed = hashString(`${bbox.map((v) => v.toFixed(3)).join(',')}|${type}|${years}`);
  const rng = mulberry32(seed);
  let nextId = ((seed % 90000) + 10000) * 10000;
  const areaKm2 = ((maxLon - minLon) * 111.32 * Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180)) * ((maxLat - minLat) * 111.32);
  const end = referenceEnd().getTime();
  const features = [];
  for (const t of types) {
    const n = EMPTY ? 0 : Math.round(areaKm2 * years * PROFILE[t].rate);
    for (let i = 0; i < n && features.length < limit; i += 1) {
      const lat = minLat + rng() * (maxLat - minLat);
      const lon = minLon + rng() * (maxLon - minLon);
      if (!inWarsaw(lat, lon)) continue;
      const date = new Date(end - Math.floor(rng() * years * 365.25) * DAY);
      nextId += 1;
      const props = makeTransaction(rng, nextId, t, lat, lon, date);
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [props.lon, props.lat] },
        properties: props,
      });
    }
  }
  return { type: 'FeatureCollection', features };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function num(params, name, { required = false, def, min, max, label }) {
  const raw = params.get(name);
  if (raw === null || raw === '') {
    if (required) throw new HttpError(400, `Brak wymaganego parametru ${label ?? name}.`);
    return def;
  }
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new HttpError(400, `Parametr ${label ?? name} musi być liczbą.`);
  if ((min !== undefined && v < min) || (max !== undefined && v > max)) {
    throw new HttpError(400, `Parametr ${label ?? name} musi mieścić się w zakresie ${min}–${max}.`);
  }
  return v;
}

const TYPES = ['lokal', 'budynek', 'dzialka'];

function parseBbox(raw) {
  const bbox = raw.split(',').map(Number);
  if (bbox.length !== 4 || bbox.some((v) => !Number.isFinite(v))) {
    throw new HttpError(400, 'Parametr bbox musi mieć postać minLon,minLat,maxLon,maxLat.');
  }
  return bbox;
}

// Udawane pobieranie obszaru: pierwsze zapytanie trwa JOB_MS, kolejne o to samo miejsce są natychmiastowe.
const JOB_MS = 5000;
const areaJobs = new Map(); // opis miejsca -> { id, started }

function jobDto({ id, started }) {
  const progress = Math.min((Date.now() - started) / JOB_MS, 1);
  return { id, status: progress < 1 ? 'running' : 'done', progress, fetched: Math.round(progress * 1840), error: null };
}

function requestArea(shape) {
  const key = JSON.stringify(shape);
  if (!areaJobs.has(key)) areaJobs.set(key, { id: String(areaJobs.size + 1), started: Date.now() });
  const job = jobDto(areaJobs.get(key));
  const ready = job.status === 'done';
  const [lon, lat] = shape.bbox ?? [shape.lon, shape.lat];
  return {
    status: ready ? 'ready' : 'fetching',
    tiles: { total: 4, missing: ready ? 0 : 4, stale: 0 },
    oldest_fetched_at: ready ? new Date().toISOString() : null,
    has_transactions: ready ? !EMPTY && inWarsaw(lat, lon) : null,
    job: ready ? null : job,
    refresh: null,
  };
}

async function readJson(req) {
  let text = '';
  for await (const chunk of req) text += chunk;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Nieprawidłowe żądanie.');
  }
}

async function handleApi(url, req, res) {
  const p = url.searchParams;
  if (req.method === 'POST') {
    if (url.pathname !== '/api/areas') throw new HttpError(404, 'Nie ma takiego zasobu API.');
    const area = requestArea(await readJson(req));
    return sendJson(res, area.job ? 202 : 200, area);
  }
  if (url.pathname.startsWith('/api/areas/jobs/')) {
    const job = [...areaJobs.values()].find((j) => j.id === url.pathname.split('/').pop());
    if (!job) throw new HttpError(404, 'Nie ma takiego zadania.');
    return sendJson(res, 200, jobDto(job));
  }
  switch (url.pathname) {
    case '/api/health':
      return sendJson(res, 200, { status: 'ok', db: true });

    case '/api/geocode': {
      const q = (p.get('q') ?? '').trim();
      if (!q) throw new HttpError(400, 'Podaj adres do wyszukania (parametr q).');
      await sleep(DELAY / 2);
      if (q.toLowerCase().includes('blad')) throw new HttpError(500, 'Usługa geokodowania jest chwilowo niedostępna.');
      return sendJson(res, 200, { results: geocodeResults(q).slice(0, 5) });
    }

    case '/api/valuation': {
      const bbox = p.get('bbox') ? parseBbox(p.get('bbox')) : null;
      const lat = bbox ? null : num(p, 'lat', { required: true, min: -90, max: 90 });
      const lon = bbox ? null : num(p, 'lon', { required: true, min: -180, max: 180 });
      const type = p.get('type');
      if (!TYPES.includes(type)) {
        throw new HttpError(400, 'Nieprawidłowy typ nieruchomości (dozwolone: lokal, budynek, dzialka).');
      }
      const radius = bbox ? null : num(p, 'radius', { def: 1000, min: 100, max: 5000, label: 'radius (promień w metrach)' });
      const years = num(p, 'years', { def: 3, min: 1, max: 10, label: 'years (liczba lat)' });
      const area = num(p, 'area', { def: null, min: 1, max: 1_000_000, label: 'area (powierzchnia)' });
      let market = p.get('market') || null;
      if (market && !['pierwotny', 'wtorny'].includes(market)) {
        throw new HttpError(400, 'Nieprawidłowy rynek (dozwolone: pierwotny, wtorny).');
      }
      if (type !== 'lokal') market = null;
      await sleep(DELAY);
      return sendJson(res, 200, valuation({ lat, lon, bbox, type, radius, years, area, market }));
    }

    case '/api/transactions': {
      const raw = parseBbox(p.get('bbox') ?? '');
      const [minLon, minLat, maxLon, maxLat] = raw;
      if (minLon >= maxLon || minLat >= maxLat) throw new HttpError(400, 'Nieprawidłowy bbox (min musi być mniejsze od max).');
      if (maxLon - minLon > 0.2001 || maxLat - minLat > 0.2001) {
        throw new HttpError(400, 'Obszar jest za duży – maksymalnie ok. 0,2° × 0,2°. Przybliż mapę.');
      }
      const type = p.get('type') || null;
      if (type && !TYPES.includes(type)) throw new HttpError(400, 'Nieprawidłowy typ nieruchomości.');
      const years = num(p, 'years', { def: 3, min: 1, max: 10 });
      const limit = num(p, 'limit', { def: 1000, min: 1, max: 5000 });
      await sleep(DELAY / 2);
      return sendJson(res, 200, transactionsInBbox(raw, type, years, limit));
    }

    case '/api/coverage':
      await sleep(DELAY / 4);
      return sendJson(res, 200, coverage());

    default:
      throw new HttpError(404, 'Nie ma takiego zasobu API.');
  }
}

async function serveStatic(url, req, res) {
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  let file = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    let st = await stat(file).catch(() => null);
    if (st?.isDirectory()) {
      file = path.join(file, 'index.html');
      st = await stat(file).catch(() => null);
    }
    if (!st && !path.extname(file)) {
      // jak try_files w nginx: nieznana ścieżka bez rozszerzenia -> index.html
      file = path.join(PUBLIC_DIR, 'index.html');
      st = await stat(file).catch(() => null);
    }
    if (!st) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Nie znaleziono');
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`Błąd serwera: ${err.message}`);
  }
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  res.on('finish', () => {
    console.log(`${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - started} ms)`);
  });

  if (!['GET', 'HEAD', 'POST'].includes(req.method)) {
    sendJson(res, 405, { error: 'Niedozwolona metoda.' });
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(url, req, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (!(err instanceof HttpError)) console.error(err);
      sendJson(res, status, { error: err instanceof HttpError ? err.message : 'Wewnętrzny błąd serwera (mock).' });
    }
    return;
  }

  await serveStatic(url, req, res);
});

server.listen(PORT, () => {
  console.log(`Wyceniarka – mock API i frontend: http://localhost:${PORT}`);
  console.log(`  public: ${PUBLIC_DIR}`);
  console.log(`  MOCK_DELAY=${DELAY} ms${EMPTY ? ', MOCK_EMPTY=1 (pusta baza)' : ''}`);
});
