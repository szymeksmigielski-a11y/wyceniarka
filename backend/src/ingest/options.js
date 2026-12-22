// Opcje linii poleceń importu (osobny moduł, żeby dało się je testować bez bazy).
import { parseArgs } from 'node:util';
import { AREAS, ALL_LAYERS, DEFAULTS, WFS_URL, defaultFromDate } from './config.js';
import { parseBboxArg } from './tiles.js';
import { isValidIsoDate } from './wfs.js';

export const HELP = `
Import transakcji z Rejestru Cen Nieruchomości (WFS GUGiK) do bazy.

Użycie:
  npm run ingest -- --area <obszar> [opcje]
  npm run ingest -- --bbox N1,E1,N2,E2 [opcje]
  npm run ingest -- --build-only

Obszar (wymagany, chyba że --build-only):
  --area <nazwa>        predefiniowany obszar: ${Object.keys(AREAS).join(', ')}
  --bbox N1,E1,N2,E2    własny prostokąt w EPSG:2180 (UWAGA: northing, easting),
                        np. 486000,636500,487200,637700 (centrum Warszawy).
  --teryt <kod>         tylko transakcje z jednego powiatu (4 cyfry, np. 1465). Taki import nie oznacza
                        obszaru jako pobranego w całości

Opcje:
  --from RRRR-MM-DD     transakcje od tej daty (domyślnie ${defaultFromDate()}, tj. 1 stycznia ${DEFAULTS.yearsBack} lat temu)
  --to RRRR-MM-DD       transakcje do tej daty (domyślnie bez ograniczenia)
  --layers <lista>      warstwy: ${ALL_LAYERS.join(',')} (domyślnie wszystkie)
  --tile <m>            bok kafla w metrach (domyślnie ${DEFAULTS.tileSize}); kafle z ponad
                        ${DEFAULTS.maxHitsPerTile} obiektami są automatycznie dzielone na 4
  --concurrency <n>     liczba równoległych zapytań do WFS, 1–${DEFAULTS.maxConcurrency} (domyślnie ${DEFAULTS.concurrency})
  --fetch-only          tylko pobierz dane do rcn_raw (bez przebudowy transactions)
  --build-only          tylko przebuduj transactions z danych już zapisanych w rcn_raw
  -h, --help            ta pomoc

Przykłady:
  npm run ingest -- --area warszawa
  npm run ingest -- --area krakow --from 2023-01-01 --layers lokale
  npm run ingest -- --area warszawa --bbox 486000,636500,487200,637700 --tile 1200
  npm run ingest -- --build-only

Baza: zmienna DATABASE_URL (domyślnie postgres://rcn:***@localhost:5433/rcn).
Usługa WFS: zmienna RCN_WFS_URL (domyślnie ${WFS_URL}).
`;


export class UsageError extends Error {}


/** Parsuje argumenty linii poleceń -> opcje importu (rzuca UsageError przy błędach). */
export function parseCliArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        area: { type: 'string' },
        bbox: { type: 'string' },
        teryt: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        layers: { type: 'string' },
        tile: { type: 'string' },
        concurrency: { type: 'string' },
        'fetch-only': { type: 'boolean', default: false },
        'build-only': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (values.help) return { help: true };

  const opts = {
    fetchOnly: values['fetch-only'],
    buildOnly: values['build-only'],
  };
  if (opts.fetchOnly && opts.buildOnly) throw new UsageError('Opcje --fetch-only i --build-only wykluczają się');

  if (!opts.buildOnly) {
    if (!values.area && !values.bbox) throw new UsageError('Podaj obszar: --area <nazwa> albo --bbox N1,E1,N2,E2');
    let area = null;
    if (values.area) {
      const key = values.area.toLowerCase();
      area = AREAS[key];
      if (!area) throw new UsageError(`Nieznany obszar "${values.area}". Dostępne: ${Object.keys(AREAS).join(', ')}`);
      opts.areaKey = key;
    }
    try {
      opts.bbox = values.bbox ? parseBboxArg(values.bbox) : area.bbox;
    } catch (err) {
      throw new UsageError(err.message);
    }
    opts.teryt = values.teryt ?? null;
    if (opts.teryt !== null && !/^\d{4}$/.test(opts.teryt)) {
      throw new UsageError(`--teryt: oczekiwano 4 cyfr kodu powiatu, otrzymano "${opts.teryt}"`);
    }
    opts.areaLabel = values.bbox
      ? `${opts.areaKey ? `${opts.areaKey}:` : ''}bbox:${values.bbox.replace(/\s+/g, '')}`
      : opts.areaKey;

    opts.from = values.from ?? defaultFromDate();
    if (!isValidIsoDate(opts.from)) throw new UsageError(`--from: niepoprawna data "${opts.from}" (RRRR-MM-DD)`);
    opts.to = values.to ?? null;
    if (opts.to !== null && !isValidIsoDate(opts.to)) throw new UsageError(`--to: niepoprawna data "${opts.to}" (RRRR-MM-DD)`);
    if (opts.to && opts.to < opts.from) throw new UsageError('--to nie może być wcześniejsze niż --from');

    opts.layers = values.layers
      ? [...new Set(values.layers.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))]
      : [...ALL_LAYERS];
    const bad = opts.layers.filter((l) => !ALL_LAYERS.includes(l));
    if (bad.length || opts.layers.length === 0) {
      throw new UsageError(`--layers: nieznane warstwy "${bad.join(',')}". Dostępne: ${ALL_LAYERS.join(',')}`);
    }

    opts.tileSize = values.tile !== undefined ? Number(values.tile) : DEFAULTS.tileSize;
    if (!Number.isFinite(opts.tileSize) || opts.tileSize < 100 || opts.tileSize > 50000) {
      throw new UsageError(`--tile: oczekiwano liczby metrów 100–50000, otrzymano "${values.tile}"`);
    }
    opts.concurrency = values.concurrency !== undefined ? Number(values.concurrency) : DEFAULTS.concurrency;
    if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > DEFAULTS.maxConcurrency) {
      throw new UsageError(`--concurrency: oczekiwano liczby całkowitej 1–${DEFAULTS.maxConcurrency}`);
    }
  } else if (values.area || values.bbox || values.layers || values.from) {
    throw new UsageError('--build-only nie przyjmuje opcji obszaru – przebudowuje transakcje z całej tabeli rcn_raw');
  }
  return opts;
}

