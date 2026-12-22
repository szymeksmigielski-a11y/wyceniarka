// Cienka warstwa nad fetch() – zawsze ścieżki względne (/api/...), nginx przekazuje je do backendu.

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function apiGet(path, params = {}, { signal } = {}) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') qs.set(key, String(value));
  }
  const query = qs.toString();
  return request(query ? `${path}?${query}` : path, { signal });
}

async function request(url, init) {
  let res;
  try {
    res = await fetch(url, { ...init, headers: { Accept: 'application/json', ...init.headers } });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('Brak połączenia z serwerem. Sprawdź, czy backend działa, i spróbuj ponownie.', 0);
  }

  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  if (!res.ok) {
    const msg = body && typeof body.error === 'string' && body.error
      ? body.error
      : `Serwer zwrócił błąd (${res.status}). Spróbuj ponownie za chwilę.`;
    throw new ApiError(msg, res.status);
  }
  if (body === null || typeof body !== 'object') {
    throw new ApiError('Serwer zwrócił nieprawidłową odpowiedź.', res.status);
  }
  return body;
}

/**
 * GET /api/geocode?q= -> { results: [{ label, lat, lon }] }
 * suggest = true: podpowiedzi w trakcie pisania (backend pyta wtedy tylko usługę GUGiK).
 */
export function geocode(q, signal, { suggest = false } = {}) {
  return apiGet('/api/geocode', { q, mode: suggest ? 'suggest' : null }, { signal });
}

/**
 * POST /api/areas – sprawdza, czy dane obszaru są w bazie; brakujące backend zaczyna pobierać.
 * shape: { bbox: [minLon, minLat, maxLon, maxLat] } albo { lat, lon, radius }
 */
export function requestArea(shape, signal) {
  return request('/api/areas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(shape),
    signal,
  });
}

/** GET /api/areas/jobs/:id -> { id, status, progress, fetched, error } */
export function getAreaJob(id, signal) {
  return apiGet(`/api/areas/jobs/${encodeURIComponent(id)}`, {}, { signal });
}

/** GET /api/valuation -> { query, stats, estimate, trend, transactions } */
export function getValuation(params, signal) {
  return apiGet('/api/valuation', params, { signal });
}

/** GET /api/coverage -> { total, by_type, bbox, last_ingest } */
export function getCoverage() {
  return apiGet('/api/coverage');
}
