// Obszar wskazany na mapie: prostokąt [minLon, minLat, maxLon, maxLat] w WGS84.
import { badRequest } from './errors.js';

export const MAX_AREA_KM2 = 25; // ok. 5 × 5 km
export const MAX_SIDE_KM = 10;
const TOLERANCE = 1.02; // frontend liczy rozmiar tym samym wzorem, zapas tylko na zaokrąglenia

const POLAND = { minLon: 14.0, minLat: 48.9, maxLon: 24.2, maxLat: 54.95 };
const OUTSIDE_POLAND = 'Wybrane miejsce leży poza Polską – Rejestr Cen Nieruchomości obejmuje tylko Polskę.';

/** Sprawdza cztery liczby [minLon, minLat, maxLon, maxLat]. */
export function checkBbox(nums) {
  if (!Array.isArray(nums) || nums.length !== 4 || !nums.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw badRequest('Parametr bbox musi mieć postać minLon,minLat,maxLon,maxLat (4 liczby, kropka dziesiętna).');
  }
  const [minLon, minLat, maxLon, maxLat] = nums;
  if ([minLon, maxLon].some((v) => v < -180 || v > 180) || [minLat, maxLat].some((v) => v < -90 || v > 90)) {
    throw badRequest('Parametr bbox zawiera współrzędne spoza zakresu (długość −180–180, szerokość −90–90).');
  }
  if (minLon >= maxLon || minLat >= maxLat) {
    throw badRequest('Nieprawidłowy bbox – wartości minimalne muszą być mniejsze od maksymalnych.');
  }
  return nums;
}

/** Parsuje tekst 'minLon,minLat,maxLon,maxLat' z parametru zapytania. */
export function parseBbox(raw) {
  return checkBbox(raw.split(',').map((s) => (/^\s*[+-]?(\d+(\.\d*)?|\.\d+)\s*$/.test(s) ? Number(s) : NaN)));
}

/** Przybliżone wymiary prostokąta w kilometrach. */
export function bboxSizeKm([minLon, minLat, maxLon, maxLat]) {
  const midLat = (((minLat + maxLat) / 2) * Math.PI) / 180;
  return { width: (maxLon - minLon) * 111.32 * Math.cos(midLat), height: (maxLat - minLat) * 111.2 };
}

/** Odrzuca zbyt duży obszar. */
export function checkAreaSize(bbox) {
  const { width, height } = bboxSizeKm(bbox);
  if (width * height > MAX_AREA_KM2 * TOLERANCE || Math.max(width, height) > MAX_SIDE_KM * TOLERANCE) {
    throw badRequest(
      `Obszar jest za duży – maksymalnie ${MAX_AREA_KM2} km² (np. 5 × 5 km) i ${MAX_SIDE_KM} km długości. Zaznacz mniejszy.`,
    );
  }
  return bbox;
}

export function checkInPoland([minLon, minLat, maxLon, maxLat]) {
  if (maxLon < POLAND.minLon || minLon > POLAND.maxLon || maxLat < POLAND.minLat || minLat > POLAND.maxLat) {
    throw badRequest(OUTSIDE_POLAND);
  }
}
