// Odczyt i walidacja parametrów zapytania (req.query). Komunikaty po polsku.
import { badRequest } from './errors.js';

export const PROPERTY_TYPES = ['lokal', 'budynek', 'dzialka'];
export const MARKETS = ['pierwotny', 'wtorny'];

/** Surowa wartość parametru (string bez białych znaków na brzegach) albo undefined, gdy brak/pusty. */
export function readParam(query, name) {
  const v = query?.[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw badRequest(`Parametr ${name} podano więcej niż raz albo w złym formacie.`);
  const s = v.trim();
  return s === '' ? undefined : s;
}

const fmt = (n) => n.toLocaleString('pl-PL', { useGrouping: n >= 10000 });

/**
 * Liczba z zakresu. Akceptuje też przecinek dziesiętny ("54,5").
 * @param {object} opts { required, def, min, max, integer, minExclusive, label }
 */
export function readNumber(query, name, opts = {}) {
  const { required = false, def, min, max, integer = false, minExclusive = false, label } = opts;
  const desc = label ? `${name} (${label})` : name;
  const raw = readParam(query, name);
  if (raw === undefined) {
    if (required) throw badRequest(`Brak wymaganego parametru ${desc}.`);
    return def;
  }
  const v = /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/.test(raw) ? Number(raw.replace(',', '.')) : NaN;
  if (!Number.isFinite(v)) throw badRequest(`Parametr ${desc} musi być liczbą.`);
  if (integer && !Number.isInteger(v)) throw badRequest(`Parametr ${desc} musi być liczbą całkowitą.`);
  const tooLow = min !== undefined && (minExclusive ? v <= min : v < min);
  const tooHigh = max !== undefined && v > max;
  if (tooLow || tooHigh) {
    if (minExclusive) {
      throw badRequest(`Parametr ${desc} musi być większy od ${fmt(min)} i nie większy niż ${fmt(max)}.`);
    }
    throw badRequest(`Parametr ${desc} musi mieścić się w zakresie ${fmt(min)}–${fmt(max)}.`);
  }
  return v;
}

/** Wartość z listy dozwolonych. */
export function readEnum(query, name, allowed, { required = false, label, missingMessage, invalidMessage } = {}) {
  const raw = readParam(query, name);
  if (raw === undefined) {
    if (required) {
      throw badRequest(missingMessage ?? `Brak wymaganego parametru ${name} (dozwolone: ${allowed.join(', ')}).`);
    }
    return null;
  }
  if (!allowed.includes(raw)) {
    throw badRequest(invalidMessage ?? `Nieprawidłowa wartość parametru ${name}${label ? ` (${label})` : ''} – dozwolone: ${allowed.join(', ')}.`);
  }
  return raw;
}

export function readLatLon(query) {
  const lat = readNumber(query, 'lat', { required: true, min: -90, max: 90, label: 'szerokość geograficzna' });
  const lon = readNumber(query, 'lon', { required: true, min: -180, max: 180, label: 'długość geograficzna' });
  return { lat, lon };
}

export function readPropertyType(query, { required }) {
  return readEnum(query, 'type', PROPERTY_TYPES, {
    required,
    missingMessage: 'Brak wymaganego parametru type (typ nieruchomości: lokal, budynek albo dzialka).',
    invalidMessage: 'Nieprawidłowy typ nieruchomości (parametr type) – dozwolone: lokal, budynek, dzialka.',
  });
}

export function readYears(query) {
  return readNumber(query, 'years', { def: 3, min: 1, max: 10, integer: true, label: 'liczba lat wstecz' });
}
