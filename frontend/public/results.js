// Budowanie HTML sekcji wyników (dane z API zawsze przez escapeHtml / formatery).
import {
  fmtPLN, fmtPricePerM2, fmtArea, fmtDate, fmtDistance, fmtInt, fmtDecimal, fmtPeriod, fmtRadius, fmtYears,
  countLabel, marketLabel, escapeHtml, TYPE_LABELS,
} from './format.js';

/** Szacunek pokazujemy z dokładnością do 1000 zł – większa precyzja byłaby pozorna. */
const roundK = (v) => (v == null ? v : Math.round(Number(v) / 1000) * 1000);
import { priceBucket } from './map.js';
import { fmtBboxSize } from './area.js';

export const LOW_COUNT_THRESHOLD = 10;

export function loadingHtml(params) {
  const where = params.bbox ? 'w zaznaczonym obszarze' : `w promieniu ${fmtRadius(params.radius)}`;
  return `<div class="loading-box"><span class="spinner" aria-hidden="true"></span>
    Szukam transakcji ${where}…</div>`;
}

/** Postęp pobierania danych obszaru, którego nie było w bazie. */
export function fetchingHtml() {
  return `<div class="fetching">
    <p><strong>Pobieram dane tego obszaru z Rejestru Cen Nieruchomości</strong></p>
    <progress max="1" value="0" aria-label="Postęp pobierania"></progress>
    <p class="meta" id="fetching-status">Łączę się z usługą GUGiK…</p>
    <p class="meta">Dzieje się to tylko za pierwszym razem – potem dane są już w bazie.</p>
  </div>`;
}

export function fetchingStatus(job) {
  if (job.status === 'queued') return 'Czekam na zakończenie pobierania innego obszaru…';
  if (job.progress >= 0.9) return `Przeliczam ceny (${countLabel(job.fetched, 'rekord', 'rekordy', 'rekordów')})…`;
  return job.fetched > 0
    ? `Pobrano ${countLabel(job.fetched, 'rekord', 'rekordy', 'rekordów')}…`
    : 'Łączę się z usługą GUGiK…';
}

export function warningHtml(message) {
  return `<div class="alert alert-warning"><p>${escapeHtml(message)}</p></div>`;
}

export function errorHtml(message) {
  return `<div class="alert alert-error" role="alert">
    <p><strong>Nie udało się wykonać wyceny.</strong></p>
    <p>${escapeHtml(message)}</p>
  </div>`;
}

/** nothingAtAll: w tym miejscu nie ma w rejestrze żadnych transakcji, niezależnie od kryteriów. */
export function emptyHtml({ bbox, nothingAtAll }) {
  if (nothingAtAll) {
    return `<div class="alert alert-warning">
      <p><strong>Rejestr nie zwrócił dla tego miejsca żadnych transakcji.</strong></p>
      <p>Albo nic tu ostatnio nie sprzedano, albo powiat nie udostępnia swoich danych w krajowej usłudze
        (dotyczy to ok. 20 z 380 powiatów). Sprawdź większy obszar, np. całą miejscowość.</p>
    </div>`;
  }
  return `<div class="alert alert-info">
    <p><strong>Brak transakcji spełniających kryteria – ${widen({ bbox })}.</strong></p>
    <p>Możesz też złagodzić pozostałe kryteria (rynek, powierzchnia) albo wybrać inne miejsce.</p>
  </div>`;
}

const widen = (q) => (q?.bbox ? 'zaznacz większy obszar lub wydłuż okres' : 'zwiększ promień lub okres');

function queryDescription(q) {
  const parts = [
    TYPE_LABELS[q.type] ?? q.type,
    q.bbox ? `zaznaczony obszar ${fmtBboxSize(q.bbox)}` : `promień ${fmtRadius(q.radius)}`,
    fmtYears(q.years),
  ];
  if (q.type === 'lokal') parts.push(`rynek: ${q.market ? marketLabel(q.market) : 'wszystkie'}`);
  if (q.area != null) parts.push(`powierzchnia ${fmtArea(q.area)} ±50%`);
  return parts.join(', ');
}

function estimateHtml(data) {
  const { estimate, query, stats } = data;
  if (estimate) {
    return `<section class="estimate" aria-labelledby="estimate-label">
      <h2 class="estimate-label" id="estimate-label">Szacowana wartość${query?.area != null ? ` dla ${fmtArea(query.area)}` : ''}</h2>
      <p class="estimate-median">≈ ${fmtPLN(roundK(estimate.median))}</p>
      <p class="estimate-range">Przedział: <strong>${fmtPLN(roundK(estimate.low))} – ${fmtPLN(roundK(estimate.high))}</strong></p>
      <p class="estimate-note">Mediana i typowy zakres (P25–P75) cen za m² z okolicy pomnożone przez podaną powierzchnię, zaokrąglone do 1000 zł.</p>
    </section>`;
  }
  if (query?.area != null && stats.count < 5) {
    return `<p class="alert alert-warning">Za mało transakcji (mniej niż 5), aby oszacować wartość nieruchomości o tej powierzchni.</p>`;
  }
  if (query?.area == null) {
    return `<p class="meta">Podaj powierzchnię, aby zobaczyć szacowaną wartość nieruchomości.</p>`;
  }
  return '';
}

export function summaryHtml(data) {
  const { stats, query } = data;
  const lowCount = stats.count < LOW_COUNT_THRESHOLD;
  const shown = Array.isArray(data.transactions) ? data.transactions.length : 0;

  return `
    ${estimateHtml(data)}
    ${lowCount ? `<div class="alert alert-warning"><p><strong>Uwaga: tylko ${countLabel(stats.count)}.</strong>
      Przy tak małej próbie wynik jest mało wiarygodny – ${widen(query)}.</p></div>` : ''}
    <dl class="stats">
      <div><dt>Mediana ceny za m²</dt><dd class="big">${fmtPricePerM2(stats.median_price_per_m2)}</dd></div>
      <div><dt>Typowy zakres (P25–P75)</dt><dd>${fmtInt(stats.p25_price_per_m2)} – ${fmtPricePerM2(stats.p75_price_per_m2)}</dd></div>
      <div><dt>Liczba transakcji</dt><dd class="big">${fmtInt(stats.count)}</dd></div>
      <div><dt>Daty transakcji</dt><dd>${fmtDate(stats.min_date)} – ${fmtDate(stats.max_date)}</dd></div>
    </dl>
    <p class="meta">Średnia: ${fmtPricePerM2(stats.mean_price_per_m2)}. Kryteria: ${escapeHtml(queryDescription(query))}.
      ${shown > 0 && shown < stats.count ? `Tabela i mapa pokazują ${fmtInt(shown)} ${query.bbox ? 'najnowszych' : 'najbliższych'} transakcji.` : ''}</p>
  `;
}

export function trendSectionHtml(trend) {
  if (!Array.isArray(trend) || trend.length === 0) return '';
  const first = trend[0];
  const last = trend[trend.length - 1];
  const aria = `Wykres liniowy: mediana ceny za m² w kolejnych kwartałach, od ${fmtPeriod(first.period)} (${fmtPricePerM2(first.median_price_per_m2)}) do ${fmtPeriod(last.period)} (${fmtPricePerM2(last.median_price_per_m2)}).`;
  const rows = trend.map((t) => `<tr><td>${fmtPeriod(t.period)}</td><td>${fmtPricePerM2(t.median_price_per_m2)}</td><td>${fmtInt(t.count)}</td></tr>`).join('');
  return `<section aria-labelledby="trend-title">
    <h2 class="section-title" id="trend-title">Mediana ceny za m² w kwartałach</h2>
    <div class="chart-box"><canvas id="trend-canvas" role="img" aria-label="${escapeHtml(aria)}"></canvas></div>
    <details class="data-table">
      <summary>Pokaż dane wykresu w tabeli</summary>
      <div class="table-wrap"><table>
        <thead><tr><th scope="col">Kwartał</th><th scope="col">Mediana</th><th scope="col">Transakcji</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </details>
  </section>`;
}

const byDateDesc = (a, b) => String(b.date ?? '').localeCompare(String(a.date ?? ''));

export function sortTransactions(transactions) {
  return [...(transactions ?? [])].sort(byDateDesc);
}

export function transactionsSectionHtml(transactions, stats) {
  if (!transactions.length) return '';
  const showMarket = transactions.some((t) => t.market);
  const showDistance = transactions.some((t) => t.distance_m != null);
  const rows = transactions.map((t) => {
    const bucket = priceBucket(t.price_per_m2, stats);
    const title = [t.address, t.rooms != null ? `${t.rooms} pok.` : null].filter(Boolean).join(', ');
    return `<tr tabindex="0" data-id="${escapeHtml(t.id)}"${title ? ` title="${escapeHtml(title)}"` : ''}>
      <td><span class="dot dot-${bucket}" aria-hidden="true"></span>${fmtDate(t.date)}</td>
      <td>${fmtInt(t.price)}</td>
      <td>${fmtDecimal(t.area_m2)}</td>
      <td>${fmtInt(t.price_per_m2)}</td>
      ${showMarket ? `<td class="text">${marketLabel(t.market)}</td>` : ''}
      ${showDistance ? `<td>${fmtDistance(t.distance_m)}</td>` : ''}
    </tr>`;
  }).join('');

  return `<section aria-labelledby="tx-title">
    <h2 class="section-title" id="tx-title">Transakcje (${fmtInt(transactions.length)}), od najnowszej</h2>
    <p class="meta tight">Kliknij wiersz, aby pokazać transakcję na mapie.</p>
    <div class="table-wrap" id="tx-table-wrap">
      <table class="tx-table">
        <thead><tr>
          <th scope="col">Data</th>
          <th scope="col">Cena, zł</th>
          <th scope="col">m²</th>
          <th scope="col">zł/m²</th>
          ${showMarket ? '<th scope="col" class="text">Rynek</th>' : ''}
          ${showDistance ? '<th scope="col">Odl.</th>' : ''}
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </section>`;
}
