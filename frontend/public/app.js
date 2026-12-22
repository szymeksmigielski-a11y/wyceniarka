// Wyceniarka – logika strony (vanilla JS, moduły ES, bez kroku budowania).
import { geocode, getValuation, getCoverage, requestArea, getAreaJob } from './api.js';
import { fmtBboxSize, isTooBig, MAX_AREA_KM2, MAX_SIDE_KM } from './area.js';
import { createMap } from './map.js';
import { renderTrendChart, destroyTrendChart } from './trend-chart.js';
import {
  loadingHtml, fetchingHtml, fetchingStatus, warningHtml, errorHtml, emptyHtml, summaryHtml, trendSectionHtml, transactionsSectionHtml, sortTransactions,
} from './results.js';
import {
  fmtInt, fmtDate, fmtDateTime, countLabel, escapeHtml, TYPE_LABELS,
} from './format.js';

const $ = (sel) => document.querySelector(sel);

const els = {
  form: $('#valuation-form'),
  address: $('#address'),
  suggestions: $('#address-suggestions'),
  addressHint: $('#address-hint'),
  pointInfo: $('#point-info'),
  area: $('#area'),
  areaLabel: $('#area-label'),
  radius: $('#radius'),
  radiusField: $('#radius-field'),
  years: $('#years'),
  marketField: $('#market-field'),
  formError: $('#form-error'),
  submit: $('#submit-btn'),
  submitLabel: $('#submit-btn .btn-label'),
  results: $('#results'),
  srStatus: $('#sr-status'),
  coverageInfo: $('#coverage-info'),
  legend: $('#map-legend'),
  mapWrap: $('.map-wrap'),
  mapHint: $('#map-hint'),
  drawBtn: $('#draw-btn'),
};

const AREA_LABELS = {
  lokal: 'Powierzchnia użytkowa lokalu (m²)',
  budynek: 'Powierzchnia użytkowa budynku (m²)',
  dzialka: 'Powierzchnia działki (m²)',
};
const AREA_PLACEHOLDERS = { lokal: 'np. 55', budynek: 'np. 140', dzialka: 'np. 800' };
const ADDRESS_HINT = els.addressHint.textContent;
const MAP_HINT = 'Kliknij punkt na mapie albo zaznacz obszar';
const DRAW_HINT = `Przeciągnij po mapie, aby zaznaczyć prostokąt (maks. ${MAX_AREA_KM2} km²)`;
const JOB_POLL_MS = 700;

const state = {
  point: null, // { lat, lon, label, source: 'address' | 'map' | 'drag' }
  bbox: null, // zaznaczony obszar [minLon, minLat, maxLon, maxLat] – zamiast punktu
  drawing: false,
  addressDirty: false, // tekst w polu adresu nie odpowiada wybranemu punktowi
  suggestions: [],
  activeIndex: -1,
  geocodeAbort: null,
  geocodeTimer: null,
  valuationAbort: null,
  lastResult: null,
  txById: new Map(),
};

// ---------------------------------------------------------------------------
// Mapa
// ---------------------------------------------------------------------------

let mapView = null;
if (typeof window.L === 'undefined') {
  els.mapHint.hidden = true;
  els.drawBtn.hidden = true;
  $('#map').innerHTML = '<p class="alert alert-error map-error">Nie udało się załadować mapy (Leaflet). Sprawdź połączenie z internetem.</p>';
} else {
  mapView = createMap($('#map'), {
    onPick: (latlon, source) => setPoint({ ...latlon, label: null, source }),
    onSelectTransaction: (id, source) => selectTransaction(id, source),
    onDraw: showDrawnSize,
    onDrawEnd: finishDrawing,
  });
  setMapHint(MAP_HINT);
}

// ---------------------------------------------------------------------------
// Miejsce wyceny: punkt z promieniem albo zaznaczony obszar
// ---------------------------------------------------------------------------

function currentType() {
  return els.form.elements.type.value;
}

function setPoint({ lat, lon, label, source }, { fit = false } = {}) {
  state.point = { lat, lon, label, source };
  state.bbox = null;
  els.radiusField.hidden = false;
  mapView?.setArea(null);
  if (source !== 'address') {
    // punkt z mapy – pole adresu czyścimy, żeby nie sugerowało innego miejsca
    els.address.value = '';
  }
  state.addressDirty = false;
  clearTimeout(state.geocodeTimer);
  state.geocodeAbort?.abort();
  closeSuggestions();
  clearFieldError(els.address);
  hideFormError();

  const coords = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  els.pointInfo.hidden = false;
  els.pointInfo.textContent = label
    ? `Wybrany punkt: ${label}`
    : `Wybrany punkt na mapie: ${coords}`;
  setMapHint(null);

  if (mapView) {
    mapView.setPoint({ lat, lon }, Number(els.radius.value));
    if (fit) mapView.fitToPlace();
  }
  markStale();
}

function setArea(bbox) {
  state.bbox = bbox;
  state.point = null;
  els.address.value = '';
  state.addressDirty = false;
  clearTimeout(state.geocodeTimer);
  state.geocodeAbort?.abort();
  closeSuggestions();
  setAddressHint(ADDRESS_HINT);
  clearFieldError(els.address);
  hideFormError();

  els.radiusField.hidden = true;
  els.pointInfo.hidden = false;
  els.pointInfo.textContent = `Zaznaczony obszar: ${fmtBboxSize(bbox)}`;
  mapView.clearPoint();
  mapView.setArea(bbox);
  markStale();
}

function setMapHint(text, isError = false) {
  els.mapHint.hidden = !text;
  els.mapHint.textContent = text ?? '';
  els.mapHint.classList.toggle('is-error', isError);
}

function setDrawing(on) {
  state.drawing = on;
  els.drawBtn.setAttribute('aria-pressed', String(on));
  els.drawBtn.textContent = on ? 'Anuluj zaznaczanie' : 'Zaznacz obszar';
}

els.drawBtn.addEventListener('click', () => {
  if (state.drawing) {
    mapView.cancelDrawing();
    return;
  }
  setDrawing(true);
  setMapHint(DRAW_HINT);
  mapView.startDrawing();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.drawing) mapView.cancelDrawing();
});

/** Rozmiar prostokąta w trakcie zaznaczania; zwraca false, gdy jest za duży. */
function showDrawnSize(bbox) {
  if (!bbox) {
    setMapHint(DRAW_HINT);
    return true;
  }
  const tooBig = isTooBig(bbox);
  setMapHint(tooBig ? `${fmtBboxSize(bbox)} – za duży obszar` : fmtBboxSize(bbox), tooBig);
  return !tooBig;
}

function finishDrawing(bbox) {
  setDrawing(false);
  if (!bbox) {
    setMapHint(state.point || state.bbox ? null : MAP_HINT);
    return;
  }
  if (isTooBig(bbox)) {
    setMapHint(`Za duży obszar: ${fmtBboxSize(bbox)}. Limit to ${MAX_AREA_KM2} km² i ${MAX_SIDE_KM} km długości – zaznacz mniejszy.`, true);
    return;
  }
  setMapHint(null);
  setArea(bbox);
  els.form.requestSubmit(); // zaznaczenie obszaru od razu pokazuje wynik
  // wynik jest pod formularzem, a użytkownik patrzy na mapę – przewiń, żeby zobaczył postęp
  els.results.scrollIntoView({ block: 'start' });
}

// ---------------------------------------------------------------------------
// Podpowiedzi adresów (combobox z listą, obsługa klawiatury)
// ---------------------------------------------------------------------------

function setAddressHint(text, isError = false) {
  els.addressHint.textContent = text;
  els.addressHint.classList.toggle('is-error', isError);
}

function closeSuggestions() {
  els.suggestions.hidden = true;
  els.suggestions.innerHTML = '';
  els.address.setAttribute('aria-expanded', 'false');
  els.address.removeAttribute('aria-activedescendant');
  state.suggestions = [];
  state.activeIndex = -1;
}

function renderSuggestions(results) {
  state.suggestions = results.slice(0, 5);
  state.activeIndex = -1;
  els.suggestions.innerHTML = state.suggestions
    .map((r, i) => `<li id="suggestion-${i}" role="option" aria-selected="false" data-index="${i}">${escapeHtml(r.label)}</li>`)
    .join('');
  const open = state.suggestions.length > 0;
  els.suggestions.hidden = !open;
  els.address.setAttribute('aria-expanded', String(open));
  els.address.removeAttribute('aria-activedescendant');
}

function setActiveSuggestion(index) {
  const items = els.suggestions.querySelectorAll('li');
  if (!items.length) return;
  const n = items.length;
  state.activeIndex = ((index % n) + n) % n;
  items.forEach((li, i) => li.setAttribute('aria-selected', String(i === state.activeIndex)));
  const active = items[state.activeIndex];
  els.address.setAttribute('aria-activedescendant', active.id);
  active.scrollIntoView({ block: 'nearest' });
}

function chooseSuggestion(index) {
  const place = state.suggestions[index];
  if (!place) return;
  els.address.value = place.label;
  setAddressHint(ADDRESS_HINT);
  setPoint({ lat: Number(place.lat), lon: Number(place.lon), label: place.label, source: 'address' }, { fit: true });
}

async function fetchSuggestions(q) {
  state.geocodeAbort?.abort();
  const ctrl = new AbortController();
  state.geocodeAbort = ctrl;
  try {
    const data = await geocode(q, ctrl.signal, { suggest: true });
    if (ctrl.signal.aborted || els.address.value.trim() !== q) return;
    const results = Array.isArray(data.results) ? data.results : [];
    renderSuggestions(results);
    if (results.length === 0) {
      setAddressHint(`Nie znaleziono adresu „${q}”. Spróbuj inaczej albo kliknij punkt na mapie.`, true);
    } else {
      setAddressHint(ADDRESS_HINT);
      announce(`${countLabel(state.suggestions.length, 'podpowiedź', 'podpowiedzi', 'podpowiedzi')}. Użyj strzałek, aby wybrać.`);
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    closeSuggestions();
    setAddressHint(`Wyszukiwanie adresu nie powiodło się: ${err.message}`, true);
  }
}

els.address.addEventListener('input', () => {
  const q = els.address.value.trim();
  state.addressDirty = !(state.point && state.point.source === 'address' && q === state.point.label);
  clearTimeout(state.geocodeTimer);
  if (q.length < 3) {
    state.geocodeAbort?.abort();
    closeSuggestions();
    setAddressHint(ADDRESS_HINT);
    return;
  }
  state.geocodeTimer = setTimeout(() => fetchSuggestions(q), 300);
});

els.address.addEventListener('keydown', (e) => {
  const open = !els.suggestions.hidden && state.suggestions.length > 0;
  switch (e.key) {
    case 'ArrowDown':
      if (open) {
        e.preventDefault();
        setActiveSuggestion(state.activeIndex + 1);
      }
      break;
    case 'ArrowUp':
      if (open) {
        e.preventDefault();
        setActiveSuggestion(state.activeIndex - 1);
      }
      break;
    case 'Enter':
      if (open && state.activeIndex >= 0) {
        e.preventDefault();
        chooseSuggestion(state.activeIndex);
      }
      break;
    case 'Escape':
      if (open) {
        e.preventDefault();
        closeSuggestions();
      }
      break;
    case 'Tab':
      closeSuggestions();
      break;
    default:
      break;
  }
});

// mousedown zamiast click: wybór następuje zanim pole straci fokus
els.suggestions.addEventListener('mousedown', (e) => {
  const li = e.target.closest('li[data-index]');
  if (!li) return;
  e.preventDefault();
  chooseSuggestion(Number(li.dataset.index));
});

els.address.addEventListener('blur', () => {
  setTimeout(() => {
    if (document.activeElement !== els.address) closeSuggestions();
  }, 100);
});

// ---------------------------------------------------------------------------
// Pola formularza
// ---------------------------------------------------------------------------

function syncTypeFields() {
  const type = currentType();
  els.areaLabel.firstChild.textContent = `${AREA_LABELS[type]} `;
  els.area.placeholder = AREA_PLACEHOLDERS[type];
  els.marketField.hidden = type !== 'lokal';
}

els.form.addEventListener('change', (e) => {
  if (e.target.name === 'type') syncTypeFields();
  if (e.target === els.radius && mapView) mapView.setRadius(Number(els.radius.value));
  if (e.target !== els.address) markStale();
});
els.area.addEventListener('input', () => {
  clearFieldError(els.area);
  markStale();
});

function setFieldError(input, message) {
  input.setAttribute('aria-invalid', 'true');
  showFormError(message);
}

function clearFieldError(input) {
  input.removeAttribute('aria-invalid');
}

function showFormError(message) {
  els.formError.textContent = message;
  els.formError.hidden = false;
}

function hideFormError() {
  els.formError.hidden = true;
  els.formError.textContent = '';
}

function parseArea(raw) {
  const s = raw.trim().replace(/\s| /g, '').replace(',', '.');
  if (s === '') return { value: null };
  if (!/^\d+(\.\d+)?$/.test(s)) return { error: 'Powierzchnia musi być liczbą, np. 54,5.' };
  const v = Number(s);
  if (!(v > 0)) return { error: 'Powierzchnia musi być większa od zera.' };
  if (v > 1_000_000) return { error: 'Podana powierzchnia jest zbyt duża.' };
  return { value: v };
}

// ---------------------------------------------------------------------------
// Wycena
// ---------------------------------------------------------------------------

function setLoading(on) {
  els.submit.disabled = on;
  els.submit.classList.toggle('is-loading', on);
  els.submitLabel.textContent = on ? 'Wyceniam…' : 'Wyceń';
  els.results.setAttribute('aria-busy', String(on));
}

function announce(text) {
  els.srStatus.textContent = '';
  // drobne opóźnienie, by czytniki ekranu ogłosiły także powtórzony tekst
  setTimeout(() => { els.srStatus.textContent = text; }, 50);
}

function markStale() {
  if (!state.lastResult || els.results.classList.contains('is-stale')) return;
  els.results.classList.add('is-stale');
  els.results.insertAdjacentHTML('afterbegin',
    '<p class="stale-note">Zmieniono kryteria – kliknij „Wyceń”, aby odświeżyć wynik.</p>');
}

els.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  hideFormError();
  clearFieldError(els.area);
  clearFieldError(els.address);

  const area = parseArea(els.area.value);
  if (area.error) {
    setFieldError(els.area, area.error);
    els.area.focus();
    return;
  }

  // Wpisany, ale niewybrany adres – bierzemy pierwszy wynik geokodowania.
  const typed = els.address.value.trim();
  if ((state.addressDirty || !(state.point || state.bbox)) && typed.length >= 3) {
    if (state.activeIndex >= 0) {
      chooseSuggestion(state.activeIndex);
    } else {
      setLoading(true);
      try {
        const data = await geocode(typed);
        const first = Array.isArray(data.results) ? data.results[0] : null;
        if (!first) {
          setLoading(false);
          setFieldError(els.address, `Nie znaleziono adresu „${typed}”. Popraw adres albo kliknij punkt na mapie.`);
          els.address.focus();
          return;
        }
        els.address.value = first.label;
        setPoint({ lat: Number(first.lat), lon: Number(first.lon), label: first.label, source: 'address' }, { fit: true });
      } catch (err) {
        setLoading(false);
        setFieldError(els.address, `Wyszukiwanie adresu nie powiodło się: ${err.message}`);
        return;
      }
    }
  }

  if (!state.point && !state.bbox) {
    setLoading(false);
    setFieldError(els.address, 'Wybierz adres z listy, kliknij punkt na mapie albo zaznacz obszar.');
    els.address.focus();
    return;
  }

  const type = currentType();
  const params = {
    ...(state.bbox
      ? { bbox: state.bbox.map((v) => v.toFixed(6)).join(',') }
      : { lat: state.point.lat.toFixed(6), lon: state.point.lon.toFixed(6), radius: els.radius.value }),
    type,
    years: els.years.value,
    area: area.value,
    market: type === 'lokal' ? els.form.elements.market.value : '',
  };
  runValuation(params);
});

async function runValuation(params) {
  state.valuationAbort?.abort();
  const ctrl = new AbortController();
  state.valuationAbort = ctrl;

  setLoading(true);
  destroyTrendChart();
  els.results.classList.remove('is-stale');
  els.results.innerHTML = loadingHtml(params);
  announce('Trwa wycena…');

  try {
    const area = await ensureArea(params, ctrl.signal);
    const data = await getValuation(params, ctrl.signal);
    if (ctrl.signal.aborted) return;
    if (area.error && !(Number(data.stats?.count) > 0)) throw new Error(area.error);
    renderValuation(data, { nothingAtAll: area.has_transactions === false });
    if (area.error) els.results.insertAdjacentHTML('afterbegin', warningHtml(area.error));
    if (area.refresh) refreshInBackground(area, params, data);
  } catch (err) {
    if (err.name === 'AbortError') return;
    state.lastResult = null;
    mapView?.clearTransactions();
    els.legend.hidden = true;
    els.results.innerHTML = errorHtml(err.message);
    announce(`Błąd: ${err.message}`);
  } finally {
    if (state.valuationAbort === ctrl) {
      state.valuationAbort = null;
      setLoading(false);
    }
  }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Czeka na koniec zadania. Zwraca ostatni stan albo null, gdy backend już go nie zna (np. po restarcie). */
async function waitForJob(job, signal, onProgress = () => {}) {
  let current = job;
  while (current.status === 'queued' || current.status === 'running') {
    onProgress(current);
    await sleep(JOB_POLL_MS);
    signal?.throwIfAborted();
    try {
      current = await getAreaJob(job.id, signal);
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }
  return current;
}

/**
 * Prosi backend o dane miejsca; jeśli nie ma ich w bazie, pokazuje postęp pobierania z WFS i czeka na koniec.
 * Zwraca odpowiedź /api/areas, ewentualnie z polem `error`, gdy nie wszystko udało się pobrać.
 */
async function ensureArea(params, signal) {
  const shape = params.bbox
    ? { bbox: params.bbox.split(',').map(Number) }
    : { lat: Number(params.lat), lon: Number(params.lon), radius: Number(params.radius) };

  let area = await requestArea(shape, signal);
  // druga próba tylko na wypadek restartu backendu w trakcie pobierania
  for (let attempt = 0; area.status === 'fetching' && attempt < 2; attempt += 1) {
    els.results.innerHTML = fetchingHtml();
    announce('Pobieram dane tego obszaru z Rejestru Cen Nieruchomości.');
    const bar = els.results.querySelector('progress');
    const status = els.results.querySelector('#fetching-status');
    const job = await waitForJob(area.job, signal, (j) => {
      bar.value = j.progress;
      status.textContent = fetchingStatus(j);
    });
    if (job?.status === 'error') return { ...area, refresh: null, error: job.error };
    area = await requestArea(shape, signal);
    loadCoverage();
  }
  return area;
}

/** Dane są, ale stare: wynik już widać, a po odświeżeniu bazy podmieniamy go na nowy. */
async function refreshInBackground(area, params, shown) {
  els.results.insertAdjacentHTML('afterbegin',
    `<p class="refresh-note" role="status">Dane z ${fmtDate(area.oldest_fetched_at)}. Sprawdzam w tle, czy są nowsze…</p>`);
  const note = els.results.querySelector('.refresh-note');
  // użytkownik mógł w międzyczasie zmienić kryteria albo zacząć nową wycenę
  const isCurrent = () => state.lastResult === shown && !els.results.classList.contains('is-stale') && !state.valuationAbort;
  try {
    const job = await waitForJob(area.refresh);
    if (!isCurrent()) return;
    if (job?.status !== 'done') {
      note.textContent = `Dane z ${fmtDate(area.oldest_fetched_at)}. Nie udało się ich teraz odświeżyć.`;
      return;
    }
    const data = await getValuation(params);
    if (!isCurrent()) return;
    renderValuation(data, { fit: false });
    loadCoverage();
  } catch {
    if (isCurrent()) note.remove(); // wynik jest na ekranie, odświeżenie można powtórzyć następnym razem
  }
}

function renderValuation(data, { nothingAtAll = false, fit = true } = {}) {
  state.lastResult = data;
  const stats = data.stats ?? {};
  const count = Number(stats.count) || 0;
  const transactions = sortTransactions(Array.isArray(data.transactions) ? data.transactions : []);
  state.txById = new Map(transactions.map((t) => [String(t.id), t]));

  if (fit) mapView?.fitToPlace();

  if (count === 0) {
    mapView?.clearTransactions();
    els.legend.hidden = true;
    els.results.innerHTML = emptyHtml({ bbox: data.query?.bbox, nothingAtAll });
    announce('Brak transakcji w tym miejscu.');
    return;
  }

  els.results.innerHTML = summaryHtml({ ...data, stats })
    + trendSectionHtml(data.trend)
    + transactionsSectionHtml(transactions, stats);

  const canvas = els.results.querySelector('#trend-canvas');
  if (canvas && !renderTrendChart(canvas, data.trend)) {
    canvas.closest('.chart-box').innerHTML = '<p class="meta">Nie udało się załadować biblioteki wykresów – dane są dostępne w tabeli poniżej.</p>';
  }

  if (mapView) {
    mapView.showTransactions(transactions, stats);
    els.legend.hidden = transactions.length === 0;
  }

  const est = data.estimate ? ` Szacowana wartość: ${fmtInt(data.estimate.median)} zł.` : '';
  announce(`Znaleziono ${countLabel(count)}. Mediana: ${fmtInt(stats.median_price_per_m2)} zł za metr kwadratowy.${est}`);
}

// ---------------------------------------------------------------------------
// Tabela <-> mapa
// ---------------------------------------------------------------------------

function selectTransaction(id, source) {
  const key = String(id);
  els.results.querySelectorAll('.tx-table tr.is-selected').forEach((tr) => {
    tr.classList.remove('is-selected');
    tr.removeAttribute('aria-current');
  });
  const row = els.results.querySelector(`.tx-table tr[data-id="${CSS.escape(key)}"]`);
  if (row) {
    row.classList.add('is-selected');
    row.setAttribute('aria-current', 'true');
    if (source === 'map') row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  // z tabeli: przesuń mapę i otwórz dymek; z mapy: dymek otwiera sam Leaflet
  mapView?.highlight(key, { pan: source !== 'map' });
  if (source !== 'map') {
    // na wąskich ekranach mapa jest nad formularzem – przewiń do niej, jeśli jej nie widać
    const r = els.mapWrap.getBoundingClientRect();
    if (r.bottom < 40 || r.top > window.innerHeight - 40) {
      els.mapWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}

els.results.addEventListener('click', (e) => {
  const row = e.target.closest('.tx-table tbody tr[data-id]');
  if (row) selectTransaction(row.dataset.id, 'table');
});

els.results.addEventListener('keydown', (e) => {
  const row = e.target.closest('.tx-table tbody tr[data-id]');
  if (!row) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    selectTransaction(row.dataset.id, 'table');
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
    next?.focus();
  }
});

// ---------------------------------------------------------------------------
// Informacja o danych w bazie
// ---------------------------------------------------------------------------

async function loadCoverage() {
  try {
    const cov = await getCoverage();
    const total = Number(cov.total) || 0;

    if (total === 0) {
      els.coverageInfo.textContent = 'Baza jest jeszcze pusta – dane pobiorą się po wybraniu miejsca.';
      return;
    }

    const byType = Array.isArray(cov.by_type) ? cov.by_type : [];
    const typeParts = byType
      .filter((t) => Number(t.count) > 0)
      .map((t) => `${TYPE_LABELS[t.type] ?? t.type}: ${fmtInt(t.count)}`);
    const minDate = byType.map((t) => t.min_date).filter(Boolean).sort()[0];
    const maxDate = byType.map((t) => t.max_date).filter(Boolean).sort().at(-1);

    let text = `Dane w bazie: ${countLabel(total)}`;
    if (typeParts.length) text += ` (${typeParts.join(', ')})`;
    if (minDate && maxDate) text += `, z okresu ${fmtDate(minDate)} – ${fmtDate(maxDate)}`;
    text += '.';
    if (cov.last_ingest) text += ` Ostatnia aktualizacja: ${fmtDateTime(cov.last_ingest)}.`;
    els.coverageInfo.textContent = text;
  } catch (err) {
    els.coverageInfo.textContent = `Nie udało się pobrać informacji o danych w bazie (${err.message})`;
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

syncTypeFields();
loadCoverage();
