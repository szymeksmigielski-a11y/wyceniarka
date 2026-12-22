// Mapa Leaflet: punkt wyceny z okręgiem promienia albo zaznaczony prostokąt + punkty transakcji.
/* global L */
import {
  fmtPLN, fmtPricePerM2, fmtArea, fmtDate, fmtDistance, fmtFloor, marketLabel, escapeHtml,
} from './format.js';

const DEFAULT_CENTER = [52.2297, 21.0122]; // Warszawa
const DEFAULT_ZOOM = 12;

const COLORS = { low: '#257de0', mid: '#7a7a7a', high: '#ec4647' };
const AREA_STYLE = {
  color: '#1b64be', weight: 2, dashArray: '6 5', fillColor: '#1b64be', fillOpacity: 0.06, interactive: false,
};
const MIN_DRAG_PX = 12; // krótsze przeciągnięcie to przypadkowe kliknięcie
const BASE_STYLE = { radius: 6, weight: 1.5, color: '#ffffff', fillOpacity: 0.9, opacity: 1 };
const SELECTED_STYLE = { radius: 10, weight: 3, color: '#111111', fillOpacity: 1 };

const toBounds = ([minLon, minLat, maxLon, maxLat]) => [[minLat, minLon], [maxLat, maxLon]];

/** Do którego przedziału ceny za m² należy transakcja (względem P25/P75 z okolicy). */
export function priceBucket(ppm2, stats) {
  if (!stats || ppm2 == null || stats.p25_price_per_m2 == null || stats.p75_price_per_m2 == null) return 'mid';
  if (ppm2 < stats.p25_price_per_m2) return 'low';
  if (ppm2 > stats.p75_price_per_m2) return 'high';
  return 'mid';
}

function popupHtml(t) {
  const details = [
    t.rooms != null ? `${escapeHtml(t.rooms)} pok.` : null,
    fmtFloor(t.floor),
    t.market ? `rynek ${marketLabel(t.market)}` : null,
  ].filter(Boolean).join(' · ');
  return `<div class="tx-popup">
    <strong>${fmtPLN(t.price)}</strong><br>
    ${fmtPricePerM2(t.price_per_m2)} · ${fmtArea(t.area_m2)}<br>
    <span class="muted">Data:</span> ${fmtDate(t.date)}${details ? `<br>${details}` : ''}
    ${t.address ? `<br>${escapeHtml(t.address)}` : ''}
    ${t.distance_m != null ? `<br><span class="muted">${fmtDistance(t.distance_m)} od punktu wyceny</span>` : ''}
  </div>`;
}

/**
 * onDraw(bbox) – zmiana prostokąta w trakcie zaznaczania; onDrawEnd(bbox | null) – koniec (null = anulowano).
 */
export function createMap(element, { onPick, onSelectTransaction, onDraw, onDrawEnd }) {
  const map = L.map(element, { zoomControl: true }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);

  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; współtwórcy <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);

  let pointMarker = null;
  let radiusCircle = null;
  let selectedId = null;
  const txLayer = L.featureGroup().addTo(map);
  const markers = new Map(); // id -> { layer, bucket }

  let areaRect = null;
  let drawing = null; // { start, rect } w trybie zaznaczania
  let ignoreClick = false;

  map.on('click', (e) => {
    if (drawing || ignoreClick) return;
    onPick({ lat: e.latlng.lat, lon: e.latlng.lng }, 'map');
  });

  function setPoint({ lat, lon }, radius) {
    const latlng = [lat, lon];
    if (!pointMarker) {
      pointMarker = L.marker(latlng, {
        draggable: true,
        keyboard: true,
        title: 'Punkt wyceny (możesz go przeciągnąć)',
        alt: 'Punkt wyceny',
        zIndexOffset: 1000,
      }).addTo(map);
      pointMarker.on('dragend', () => {
        const ll = pointMarker.getLatLng();
        onPick({ lat: ll.lat, lon: ll.lng }, 'drag');
      });
      radiusCircle = L.circle(latlng, {
        radius,
        ...AREA_STYLE,
      }).addTo(map);
    } else {
      pointMarker.setLatLng(latlng);
      radiusCircle.setLatLng(latlng);
      radiusCircle.setRadius(radius);
    }
  }

  function clearPoint() {
    pointMarker?.remove();
    radiusCircle?.remove();
    pointMarker = null;
    radiusCircle = null;
  }

  /** Pokazuje zaznaczony prostokąt (null = usuwa). */
  function setArea(bbox) {
    areaRect?.remove();
    areaRect = bbox ? L.rectangle(toBounds(bbox), AREA_STYLE).addTo(map) : null;
  }

  // --- zaznaczanie prostokąta: przeciągnięcie myszą, palcem albo rysikiem ---

  function startDrawing() {
    if (drawing) return;
    drawing = { start: null, rect: null };
    map.dragging.disable();
    element.classList.add('is-drawing');
  }

  function stopDrawing(bbox) {
    if (!drawing) return;
    drawing.rect?.remove();
    drawing = null;
    map.dragging.enable();
    element.classList.remove('is-drawing');
    // przeglądarka wyśle jeszcze zdarzenie click – nie może ustawić punktu wyceny
    ignoreClick = true;
    setTimeout(() => { ignoreClick = false; }, 300);
    onDrawEnd(bbox);
  }

  const drawnBbox = (e) => {
    const b = L.latLngBounds(drawing.start.latlng, map.mouseEventToLatLng(e));
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  };

  element.addEventListener('pointerdown', (e) => {
    if (!drawing || !e.isPrimary || e.button !== 0 || e.target.closest('.leaflet-control')) return;
    e.preventDefault();
    element.setPointerCapture(e.pointerId);
    drawing.start = { latlng: map.mouseEventToLatLng(e), x: e.clientX, y: e.clientY };
  }, true);

  element.addEventListener('pointermove', (e) => {
    if (!drawing?.start || !e.isPrimary) return;
    const bbox = drawnBbox(e);
    if (drawing.rect) drawing.rect.setBounds(toBounds(bbox));
    else drawing.rect = L.rectangle(toBounds(bbox), AREA_STYLE).addTo(map);
    const ok = onDraw(bbox);
    drawing.rect.setStyle({ color: ok ? AREA_STYLE.color : '#dc3c3d', fillColor: ok ? AREA_STYLE.color : '#dc3c3d' });
  });

  element.addEventListener('pointerup', (e) => {
    if (!drawing?.start || !e.isPrimary) return;
    const { x, y } = drawing.start;
    if (Math.min(Math.abs(e.clientX - x), Math.abs(e.clientY - y)) < MIN_DRAG_PX) {
      resetDrag(); // za mały ruch – zostajemy w trybie zaznaczania
      return;
    }
    stopDrawing(drawnBbox(e));
  });
  element.addEventListener('pointercancel', () => { if (drawing) resetDrag(); });

  function resetDrag() {
    drawing.rect?.remove();
    drawing.rect = null;
    drawing.start = null;
    onDraw(null);
  }

  function setRadius(radius) {
    if (radiusCircle) radiusCircle.setRadius(radius);
  }

  /** Dopasowuje widok do okręgu albo zaznaczonego prostokąta. */
  function fitToPlace() {
    const shape = areaRect ?? radiusCircle;
    if (shape) map.fitBounds(shape.getBounds(), { padding: [24, 24], maxZoom: 17 });
  }

  function clearTransactions() {
    txLayer.clearLayers();
    markers.clear();
    selectedId = null;
  }

  function showTransactions(transactions, stats) {
    clearTransactions();
    // najstarsze najpierw, by najnowsze były rysowane na wierzchu
    for (let i = transactions.length - 1; i >= 0; i -= 1) {
      const t = transactions[i];
      if (!Number.isFinite(t.lat) || !Number.isFinite(t.lon)) continue;
      const id = String(t.id);
      const bucket = priceBucket(t.price_per_m2, stats);
      const layer = L.circleMarker([t.lat, t.lon], {
        ...BASE_STYLE,
        fillColor: COLORS[bucket],
        bubblingMouseEvents: false, // klik w transakcję nie przestawia punktu wyceny
      });
      layer.bindPopup(popupHtml(t), { autoPanPadding: [30, 30] });
      layer.on('click', () => onSelectTransaction(id, 'map'));
      layer.on('popupclose', () => {
        if (selectedId === id) resetSelection();
      });
      layer.addTo(txLayer);
      markers.set(id, { layer, bucket });
    }
  }

  function resetSelection() {
    const prev = markers.get(selectedId);
    if (prev) prev.layer.setStyle({ ...BASE_STYLE, fillColor: COLORS[prev.bucket] });
    selectedId = null;
  }

  function highlight(rawId, { pan = true } = {}) {
    const id = String(rawId);
    if (selectedId !== null && selectedId !== id) resetSelection();
    const entry = markers.get(id);
    if (!entry) return;
    selectedId = id;
    entry.layer.setStyle({ ...SELECTED_STYLE, fillColor: COLORS[entry.bucket] });
    entry.layer.bringToFront();
    if (pan) {
      const ll = entry.layer.getLatLng();
      map.panTo(ll);
      entry.layer.openPopup();
    }
  }

  return {
    map, setPoint, clearPoint, setRadius, setArea, fitToPlace, startDrawing, cancelDrawing: () => stopDrawing(null),
    showTransactions, clearTransactions, highlight,
  };
}
