// Zaznaczony obszar: prostokąt [minLon, minLat, maxLon, maxLat]. Limity te same co w backendzie (lib/area.js).

export const MAX_AREA_KM2 = 25;
export const MAX_SIDE_KM = 10;

const kmFmt = new Intl.NumberFormat('pl-PL', { maximumFractionDigits: 1, minimumFractionDigits: 1 });

export function bboxSizeKm([minLon, minLat, maxLon, maxLat]) {
  const midLat = (((minLat + maxLat) / 2) * Math.PI) / 180;
  return { width: (maxLon - minLon) * 111.32 * Math.cos(midLat), height: (maxLat - minLat) * 111.2 };
}

export function isTooBig(bbox) {
  const { width, height } = bboxSizeKm(bbox);
  return width * height > MAX_AREA_KM2 || Math.max(width, height) > MAX_SIDE_KM;
}

/** np. "2,1 × 1,8 km" */
export function fmtBboxSize(bbox) {
  const { width, height } = bboxSizeKm(bbox);
  return `${kmFmt.format(width)} × ${kmFmt.format(height)} km`;
}
