// Formatowanie adresów z RCN (LOK_ADRES / BUD_ADRES / DZI_ADRES) do czytelnej postaci.
//
// Przykłady wejścia:
//   'MSC:Warszawa;UL:ulica Geodezyjna;NR_PORZ:60A'        -> 'ul. Geodezyjna 60A, Warszawa'
//   'MSC:KRAKÓW;UL:ŚW. SEBASTIANA;NR_PORZ:13'             -> 'ul. Św. Sebastiana 13, Kraków'
//   'MSC:Warszawa;UL:Aleje Jerozolimskie;NR_PORZ:42'      -> 'al. Jerozolimskie 42, Warszawa'
//   'MSC:KRAKÓW|MSC:KRAKÓW;UL:ŚW. TOMASZA;NR_PORZ:34'     -> 'ul. Św. Tomasza 34, Kraków' (wybór pełniejszego)
//   'MSC:KRAKÓW;NR_PORZ:31'                               -> 'Kraków 31'
// Wielkość liter: napisy w całości WIELKIMI literami zamieniamy na „Tytułowe”, inne zostawiamy.

// Cechy ulic (pierwsze słowo nazwy) -> skrót. Klucze małymi literami, bez kropki.
const STREET_PREFIXES = {
  ulica: 'ul.',
  ul: 'ul.',
  aleja: 'al.',
  aleje: 'al.',
  al: 'al.',
  plac: 'pl.',
  pl: 'pl.',
  osiedle: 'os.',
  os: 'os.',
};

// Pierwsze słowa, które same są częścią nazwy (nie dodajemy przed nimi 'ul.').
const NAME_WORDS_WITHOUT_PREFIX = new Set([
  'rondo',
  'rynek',
  'skwer',
  'bulwar',
  'bulwary',
  'park',
  'most',
  'wybrzeże',
  'pasaż',
  'zaułek',
  'ogród',
  'ogrody',
  'droga',
  'trakt',
  'wał',
  'wały',
  'kopiec',
  'błonia',
  'ślad',
  'szosa',
]);

const ROMAN = /^(?=[IVXLC]+$)(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/;

/** Czy tekst jest w całości pisany wielkimi literami (i zawiera jakieś litery)? */
function isAllCaps(s) {
  return /\p{Lu}/u.test(s) && !/\p{Ll}/u.test(s);
}

/**
 * 'JÓZEFA IGNACEGO KRASZEWSKIEGO' -> 'Józefa Ignacego Kraszewskiego'
 * 'RTM. ZBIGNIEWA DUNIN-WĄSOWICZA' -> 'Rtm. Zbigniewa Dunin-Wąsowicza'
 * 'JANA III SOBIESKIEGO' -> 'Jana III Sobieskiego', "SERENO FENN'A" -> "Sereno Fenn'a"
 */
export function titleCase(s) {
  return s
    .toLocaleLowerCase('pl-PL')
    .replace(/(^|[\s\-.(/"„])(\p{L})/gu, (m, sep, ch) => sep + ch.toLocaleUpperCase('pl-PL'))
    .replace(/(^|\s)([\p{L}]+)(?=\s|$|[.,])/gu, (m, sep, word) => {
      const up = word.toLocaleUpperCase('pl-PL');
      return ROMAN.test(up) && up.length >= 2 ? sep + up : m;
    });
}

function normCase(s) {
  return isAllCaps(s) ? titleCase(s) : s;
}

/** Parsuje jeden segment 'KLUCZ:wartość;KLUCZ:wartość' -> obiekt. */
function parseSegment(seg) {
  const out = {};
  for (const part of seg.split(';')) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim().toUpperCase();
    const value = part.slice(i + 1).trim().replace(/\s+/g, ' ');
    if (value && !(key in out)) out[key] = value;
  }
  return out;
}

/** Nazwa ulicy z cechą -> 'ul. X' / 'al. X' / 'pl. X' / 'os. X' / 'Rondo X' / … */
export function formatStreet(raw) {
  if (!raw) return null;
  const s = normCase(raw.trim().replace(/\s+/g, ' '));
  const m = /^(\S+?)(\.?)\s+(.+)$/u.exec(s);
  if (m) {
    const first = m[1].toLocaleLowerCase('pl-PL');
    const prefix = STREET_PREFIXES[first];
    if (prefix) return `${prefix} ${m[3]}`;
    if (NAME_WORDS_WITHOUT_PREFIX.has(first)) return s[0].toLocaleUpperCase('pl-PL') + s.slice(1);
  }
  return `ul. ${s}`;
}

/**
 * Pełny adres RCN -> 'ul. X 5, Miasto' (albo null, gdy nic sensownego nie ma).
 * Przy kilku adresach (rozdzielonych '|') bierzemy pierwszy z ulicą i numerem.
 */
export function formatAddress(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const segments = raw
    .split('|')
    .map(parseSegment)
    .filter((a) => Object.keys(a).length > 0);
  if (segments.length === 0) return null;
  const score = (a) => (a.UL ? 2 : 0) + (a.NR_PORZ ? 1 : 0) + (a.MSC ? 0.5 : 0);
  const best = segments.reduce((acc, a) => (score(a) > score(acc) ? a : acc), segments[0]);

  const city = best.MSC ? normCase(best.MSC) : null;
  const street = best.UL ? formatStreet(best.UL) : null;
  const nr = best.NR_PORZ || null;

  let line;
  if (street) line = nr ? `${street} ${nr}` : street;
  else if (city && nr) return `${city} ${nr}`; // miejscowość bez ulic: 'Kraków 31'
  else line = null;

  if (line && city) return `${line}, ${city}`;
  return line || city || null;
}
