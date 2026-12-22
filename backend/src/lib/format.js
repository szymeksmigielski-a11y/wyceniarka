// Drobne funkcje formatujące wartości w odpowiedziach API.

/** Zaokrąglenie do pełnych jednostek; null/undefined/NaN -> null. */
export function roundInt(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** Zaokrąglenie do `digits` miejsc po przecinku; null -> null. */
export function roundTo(v, digits) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** Liczba albo null (np. numeric z bazy już jest liczbą, ale json_agg może zwrócić string). */
export function numOrNull(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Date | string -> 'YYYY-MM-DDTHH:MM:SSZ' (UTC, bez milisekund) albo null. */
export function isoUtc(v) {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Wiersz transakcji (z bazy) -> element listy w kształcie kontraktu API. */
export function transactionDto(r, { withDistance = true } = {}) {
  const dto = {
    id: Number(r.id),
    date: r.transaction_date,
    price: numOrNull(r.price),
    area_m2: numOrNull(r.area_m2),
    price_per_m2: roundInt(r.price_per_m2),
    market: r.market ?? null,
    rooms: r.rooms ?? null,
    floor: r.floor ?? null,
    address: r.address ?? null,
  };
  if (withDistance) dto.distance_m = roundInt(r.distance_m);
  dto.lat = roundTo(r.lat, 6);
  dto.lon = roundTo(r.lon, 6);
  return dto;
}
