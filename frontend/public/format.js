// Formatowanie liczb, dat i etykiet po polsku.

const NBSP = ' ';

// useGrouping: 'always' – separator tysięcy także dla liczb 4-cyfrowych (spójne kolumny w tabeli).
const intFmt = new Intl.NumberFormat('pl-PL', { maximumFractionDigits: 0, useGrouping: 'always' });
const dec1Fmt = new Intl.NumberFormat('pl-PL', { maximumFractionDigits: 1, useGrouping: 'always' });

const isNum = (n) => n !== null && n !== undefined && n !== '' && Number.isFinite(Number(n));

export function fmtInt(n) {
  return isNum(n) ? intFmt.format(Math.round(Number(n))) : '–';
}

export function fmtPLN(n) {
  return isNum(n) ? `${fmtInt(n)}${NBSP}zł` : '–';
}

export function fmtPricePerM2(n) {
  return isNum(n) ? `${fmtInt(n)}${NBSP}zł/m²` : '–';
}

export function fmtDecimal(n) {
  return isNum(n) ? dec1Fmt.format(Number(n)) : '–';
}

export function fmtArea(n) {
  return isNum(n) ? `${dec1Fmt.format(Number(n))}${NBSP}m²` : '–';
}

export function fmtDistance(m) {
  if (!isNum(m)) return '–';
  const v = Number(m);
  return v < 1000 ? `${intFmt.format(Math.round(v))}${NBSP}m` : `${dec1Fmt.format(v / 1000)}${NBSP}km`;
}

/** "2025-10-02" -> "02.10.2025" (bez konwersji stref czasowych). */
export function fmtDate(iso) {
  if (!iso) return '–';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso);
}

/** Znacznik czasu ISO -> "15.12.2026, 11:00" w czasie lokalnym. */
export function fmtDateTime(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const ROMAN = { 1: 'I', 2: 'II', 3: 'III', 4: 'IV' };

/** "2023-Q1" -> "I kw. 2023" */
export function fmtPeriod(period) {
  const m = /^(\d{4})-Q([1-4])$/.exec(String(period));
  return m ? `${ROMAN[m[2]]}${NBSP}kw.${NBSP}${m[1]}` : String(period);
}

/** Polska odmiana: plural(5, 'transakcja', 'transakcje', 'transakcji') -> "transakcji" */
export function plural(n, one, few, many) {
  const a = Math.abs(Number(n));
  if (a === 1) return one;
  const d = a % 10;
  const dd = a % 100;
  if (d >= 2 && d <= 4 && !(dd >= 12 && dd <= 14)) return few;
  return many;
}

export function countLabel(n, one = 'transakcja', few = 'transakcje', many = 'transakcji') {
  return `${fmtInt(n)} ${plural(n, one, few, many)}`;
}

export function fmtRadius(m) {
  return Number(m) >= 1000 ? `${dec1Fmt.format(Number(m) / 1000)}${NBSP}km` : `${fmtInt(m)}${NBSP}m`;
}

export function fmtYears(y) {
  const n = Number(y);
  if (n === 1) return 'ostatni rok';
  return `ostatnie ${n} ${plural(n, 'rok', 'lata', 'lat')}`;
}

export const TYPE_LABELS = {
  lokal: 'lokale',
  budynek: 'domy / budynki',
  dzialka: 'działki',
};

export function marketLabel(m) {
  if (m === 'pierwotny') return 'pierwotny';
  if (m === 'wtorny') return 'wtórny';
  return '–';
}

export function fmtFloor(f) {
  if (!isNum(f)) return null;
  return Number(f) === 0 ? 'parter' : `piętro ${f}`;
}

const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => HTML_ESC[c]);
}
