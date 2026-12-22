// Krok „build”: przebudowa tabeli `transactions` z surowych danych `rcn_raw`.
//
// Całość w jednej transakcji bazy: DELETE + INSERT … SELECT (API do końca widzi stare dane).
// Zasady normalizacji i oznaczania wartości odstających opisuje README.md w tym katalogu.
//
// Z opcją `scoped` przebudowywane są tylko akty, które mają choć jeden obiekt w podanych prostokątach.
import { formatAddress } from './address.js';
import { deedHashSql } from '../schema.js';

const BUILD_LOCK = 7_420_012; // jedna przebudowa naraz (API i import w osobnych procesach)

/** Progi oznaczania rekordów odstających (is_outlier). */
export const OUTLIER_RULES = {
  minPrice: 1000, // zł – niższa cena (0, 1 zł, …) to nie jest cena rynkowa
  minDate: '2000-01-01',
  marketKinds: ['wolnyRynek', 'sprzedazPrzetargowa'], // + NULL; pozostałe rodzaje = 'nierynkowa'
  pricePerM2: {
    lokal: [2000, 100000],
    budynek: [500, 50000],
    dzialka: [5, 50000], // działki inwestycyjne w centrum Warszawy: 20–45 tys. zł/m² (rynkowe!)
  },
  lokalArea: [10, 500], // m²
};

// Kody powodów (outlier_reason, rozdzielane przecinkami)
export const OUTLIER_REASONS = {
  brak_ceny: 'brak ceny',
  pakiet: 'cena pakietowa (kilka nieruchomości w jednej cenie, nie da się rozdzielić)',
  cena_niska: `cena poniżej ${OUTLIER_RULES.minPrice} zł`,
  data_przyszla: 'data transakcji w przyszłości',
  data_stara: `data transakcji przed ${OUTLIER_RULES.minDate}`,
  nierynkowa: 'transakcja nierynkowa (bonifikata, bezprzetargowa, egzekucja, cel publiczny…)',
  udzial: 'sprzedaż udziału (NIER_UDZIAL < 1)',
  cena_m2_niska: 'nieprawdopodobnie niska cena za m²',
  cena_m2_wysoka: 'nieprawdopodobnie wysoka cena za m²',
  powierzchnia: `nieprawdopodobna powierzchnia lokalu (poza ${OUTLIER_RULES.lokalArea.join('–')} m²)`,
};

const n = (v) => {
  const x = Number(v);
  if (!Number.isFinite(x)) throw new Error(`Niepoprawna liczba w regułach: ${v}`);
  return String(x);
};
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

// Funkcje pomocnicze w schemacie pg_temp (znikają z sesją – nic nie zostaje w bazie).
const SQL_HELPERS = String.raw`
CREATE OR REPLACE FUNCTION pg_temp.rcn_num(t text) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN t ~ '^\s*-?[0-9]+([.,][0-9]+)?([eE][-+]?[0-9]{1,2})?\s*$'
              THEN replace(btrim(t), ',', '.')::numeric END $$;

CREATE OR REPLACE FUNCTION pg_temp.rcn_int(t text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN t ~ '^\s*-?[0-9]{1,6}\s*$' THEN btrim(t)::integer END $$;

-- udział 'a/b' -> a/b (NULL dla śmieci typu '/', '' albo b = 0)
CREATE OR REPLACE FUNCTION pg_temp.rcn_share(t text) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN t ~ '^\s*[0-9]{1,15}\s*/\s*[0-9]{1,15}\s*$' THEN
           CASE WHEN btrim(split_part(t, '/', 2))::numeric > 0
                THEN btrim(split_part(t, '/', 1))::numeric / btrim(split_part(t, '/', 2))::numeric END
         END $$;

-- data 'RRRR-MM-DD' (NULL dla niepoprawnych dat kalendarzowych)
CREATE OR REPLACE FUNCTION pg_temp.rcn_date(t text) RETURNS date LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF t IS NULL OR t !~ '^\s*[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN RETURN NULL; END IF;
  RETURN substr(btrim(t), 1, 10)::date;
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.rcn_ts(t text) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF t IS NULL OR t !~ '^\s*[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN RETURN NULL; END IF;
  RETURN btrim(t)::timestamptz;
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

-- punkt reprezentatywny (w EPSG:4326): punkt bez zmian, wielokąty -> ST_PointOnSurface sumy;
-- uszkodzone geometrie nie mogą przerwać przebudowy
CREATE OR REPLACE FUNCTION pg_temp.rcn_point(g geometry) RETURNS geometry LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE p geometry;
BEGIN
  IF g IS NULL OR ST_IsEmpty(g) THEN RETURN NULL; END IF;
  IF GeometryType(g) = 'POINT' THEN
    p := g;
  ELSE
    BEGIN
      p := ST_PointOnSurface(ST_UnaryUnion(ST_MakeValid(g)));
    EXCEPTION WHEN others THEN p := NULL;
    END;
    IF p IS NULL OR ST_IsEmpty(p) THEN
      BEGIN
        p := ST_PointOnSurface(g);
      EXCEPTION WHEN others THEN p := ST_Centroid(g);
      END;
    END IF;
  END IF;
  IF p IS NULL OR ST_IsEmpty(p) THEN RETURN NULL; END IF;
  RETURN ST_Transform(ST_SetSRID(ST_Force2D(p), 2180), 4326);
END $$;
`;

// 1) Wiersze surowe z typami. Bierzemy tylko to, co ma sens jako osobna nieruchomość:
//    lokale – nieruchomości lokalowe, budynki – zabudowane/budynkowe, dzialki – niezabudowane.
//    (Te same sprzedaże mieszkań występują też w warstwach budynki/dzialki – tych nie liczymy.)
const sqlStage = (scoped) => String.raw`
CREATE TEMP TABLE rcn_stg ON COMMIT DROP AS
SELECT r.layer, r.gid, r.teryt, r.geom,
       nullif(btrim(p->>'TRAN_LOKALNY_ID_IIP'), '')                 AS tran_id,
       pg_temp.rcn_ts(p->>'TRAN_WERSJA_ID')                         AS version_ts,
       nullif(btrim(p->>'TRAN_RODZAJ_TRANS'), '')                   AS kind,
       CASE p->>'TRAN_RODZAJ_RYNKU' WHEN 'rynekPierwotny' THEN 'pierwotny'
                                    WHEN 'rynekWtorny'    THEN 'wtorny' END AS market,
       pg_temp.rcn_num(p->>'TRAN_CENA_BRUTTO')                      AS price_total,
       nullif(btrim(p->>'DOK_OZNACZENIE'), '')                      AS dok_ozn,
       pg_temp.rcn_date(p->>'DOK_DATA')                             AS dok_date,
       concat_ws('|', r.teryt, btrim(p->>'DOK_OZNACZENIE'), p->>'DOK_DATA', p->>'TRAN_CENA_BRUTTO') AS deed_key,
       p->>'NIER_RODZAJ'                                            AS property_kind,
       p->>'NIER_PRAWO'                                             AS right_kind,
       nullif(btrim(p->>'NIER_UDZIAL'), '')                         AS share,
       pg_temp.rcn_share(p->>'NIER_UDZIAL')                         AS share_ratio,
       pg_temp.rcn_num(p->>'NIER_CENA_BRUTTO')                      AS nier_price,
       coalesce(nullif(btrim(coalesce(p->>'LOK_ID_LOKALU', p->>'BUD_ID_BUDYNKU', p->>'DZI_ID_DZIALKI')), ''),
                r.layer || ':' || r.gid)                            AS obj_id,
       pg_temp.rcn_num(coalesce(p->>'LOK_CENA_BRUTTO', p->>'BUD_CENA_BRUTTO', p->>'DZI_CENA_BRUTTO')) AS obj_price,
       pg_temp.rcn_num(coalesce(p->>'LOK_POW_UZYT', p->>'BUD_POW_UZYT')) AS obj_area,
       nullif(btrim(coalesce(p->>'LOK_FUNKCJA', p->>'BUD_RODZAJ', p->>'DZI_SPOSOB_UZYT')), '') AS function,
       pg_temp.rcn_int(p->>'LOK_LICZBA_IZB')                        AS rooms,
       pg_temp.rcn_int(p->>'LOK_NR_KOND')                           AS floor,
       nullif(btrim(coalesce(p->>'LOK_ADRES', p->>'BUD_ADRES', p->>'DZI_ADRES')), '') AS address_raw,
       nullif(btrim(p->>'DZI_NR_DZIALKI'), '')                      AS parcel_no,
       nullif(btrim(p->>'DZI_PRZEZN_WMPZP'), '')                    AS zoning,
       CASE WHEN r.geom IS NOT NULL AND r.layer <> 'lokale' THEN ST_Area(r.geom) END AS geom_area
FROM rcn_raw r
${scoped ? `JOIN rcn_scope s ON s.deed = ${deedHashSql('r.')}` : ''}
CROSS JOIN LATERAL (SELECT r.props AS p) x
WHERE (r.layer = 'lokale'  AND coalesce(r.props->>'NIER_RODZAJ', 'nieruchomoscLokalowa') = 'nieruchomoscLokalowa')
   OR (r.layer = 'budynki' AND r.props->>'NIER_RODZAJ' IN ('nieruchomoscGruntowaZabudowana', 'nieruchomoscBudynkowa'))
   OR (r.layer = 'dzialki' AND r.props->>'NIER_RODZAJ' = 'nieruchomoscGruntowaNiezabudowana')`;

// 2) Rekordy: lokal = 1 wiersz; budynek/działka = grupa wierszy jednej nieruchomości w transakcji.
const SQL_RECORDS = String.raw`
CREATE TEMP TABLE rcn_rec ON COMMIT DROP AS
WITH
-- lokale: ten sam lokal w tym samym akcie zarejestrowany dwukrotnie (różne id transakcji,
-- różne wersje) -> zostawiamy najnowszą wersję
lok AS (
  SELECT DISTINCT ON (teryt, dok_ozn, dok_date, obj_id) *
  FROM rcn_stg
  WHERE layer = 'lokale'
  ORDER BY teryt, dok_ozn, dok_date, obj_id, version_ts DESC NULLS LAST, gid DESC
),
-- budynki/działki: nieruchomość w transakcji = (akt, id transakcji, cena nieruchomości);
-- w jej ramach każdy budynek/działka liczony raz
grp_src AS (
  SELECT DISTINCT ON (layer, deed_key, tran_id, nier_price, obj_id) *
  FROM rcn_stg
  WHERE layer IN ('budynki', 'dzialki')
  ORDER BY layer, deed_key, tran_id, nier_price, obj_id, version_ts DESC NULLS LAST, gid DESC
),
grp AS (
  SELECT layer, deed_key, tran_id, nier_price,
         min(gid)                                   AS gid,
         count(*)                                   AS n_obj,
         array_agg(obj_id ORDER BY obj_id)          AS sig,
         max(version_ts)                            AS version_ts,
         -- atrybuty nieruchomości: z obiektu o największej powierzchni (geometrii)
         (array_agg(teryt         ORDER BY geom_area DESC NULLS LAST, gid))[1] AS teryt,
         (array_agg(dok_ozn       ORDER BY geom_area DESC NULLS LAST, gid))[1] AS dok_ozn,
         (array_agg(dok_date      ORDER BY geom_area DESC NULLS LAST, gid))[1] AS dok_date,
         (array_agg(kind          ORDER BY geom_area DESC NULLS LAST, gid))[1] AS kind,
         (array_agg(market        ORDER BY geom_area DESC NULLS LAST, gid))[1] AS market,
         (array_agg(price_total   ORDER BY geom_area DESC NULLS LAST, gid))[1] AS price_total,
         (array_agg(property_kind ORDER BY geom_area DESC NULLS LAST, gid))[1] AS property_kind,
         (array_agg(right_kind    ORDER BY geom_area DESC NULLS LAST, gid))[1] AS right_kind,
         (array_agg(share         ORDER BY geom_area DESC NULLS LAST, gid))[1] AS share,
         (array_agg(share_ratio   ORDER BY geom_area DESC NULLS LAST, gid))[1] AS share_ratio,
         (array_agg(function      ORDER BY geom_area DESC NULLS LAST, gid))[1] AS function,
         (array_agg(address_raw   ORDER BY (address_raw IS NULL), geom_area DESC NULLS LAST, gid))[1] AS address_raw,
         -- cena obiektów (BUD_/DZI_CENA_BRUTTO) tylko gdy podana dla wszystkich obiektów
         CASE WHEN count(obj_price) = count(*) THEN sum(obj_price) END AS obj_price,
         CASE WHEN layer = 'budynki'
              -- pow. użytkowa budynków – tylko gdy podana dla wszystkich budynków nieruchomości
              THEN CASE WHEN count(obj_area) = count(*) THEN sum(obj_area) END
              -- działki: suma powierzchni poligonów w EPSG:2180 (DZI_POW_EWID ma różne jednostki)
              ELSE CASE WHEN count(geom) = count(*) THEN sum(geom_area)::numeric END
         END AS area_m2,
         string_agg(DISTINCT parcel_no, ', ' ORDER BY parcel_no) AS parcel_numbers,
         (SELECT string_agg(DISTINCT btrim(z), ';' ORDER BY btrim(z))
            FROM unnest(string_to_array(string_agg(zoning, ';'), ';')) AS z
           WHERE btrim(z) <> '')                    AS zoning,
         pg_temp.rcn_point(ST_Collect(geom))       AS geom
  FROM grp_src
  GROUP BY layer, deed_key, tran_id, nier_price
),
-- ta sama nieruchomość (ten sam zestaw budynków/działek) w tym samym akcie pod dwoma id transakcji
grp_dedup AS (
  SELECT DISTINCT ON (layer, teryt, dok_ozn, dok_date, sig, share) *
  FROM grp
  ORDER BY layer, teryt, dok_ozn, dok_date, sig, share, version_ts DESC NULLS LAST, gid DESC
)
SELECT 'lokale'::text AS layer, 'lokale:' || gid AS source_key, 'lokal'::text AS property_type,
       teryt, tran_id, deed_key, dok_date, kind, market, property_kind, right_kind, share, share_ratio,
       function, obj_price, nier_price, price_total, obj_area AS area_m2, rooms, floor, address_raw,
       NULL::text AS parcel_numbers, NULL::text AS zoning, pg_temp.rcn_point(geom) AS geom, version_ts
FROM lok
UNION ALL
SELECT layer, layer || ':' || gid, CASE layer WHEN 'budynki' THEN 'budynek' ELSE 'dzialka' END,
       teryt, tran_id, deed_key, dok_date, kind, market, property_kind, right_kind, share, share_ratio,
       function, obj_price, nier_price, price_total, area_m2, NULL::integer, NULL::integer, address_raw,
       parcel_numbers, zoning, geom, version_ts
FROM grp_dedup`;

// 3) Cena, cena za m² i oznaczenie wartości odstających.
function sqlFinal(rules) {
  const [lokLo, lokHi] = rules.pricePerM2.lokal.map(n);
  const [budLo, budHi] = rules.pricePerM2.budynek.map(n);
  const [dzLo, dzHi] = rules.pricePerM2.dzialka.map(n);
  const [areaLo, areaHi] = rules.lokalArea.map(n);
  const kinds = rules.marketKinds.map(lit).join(', ');
  return String.raw`
CREATE TEMP TABLE rcn_final ON COMMIT DROP AS
WITH
d AS (
  SELECT r.*,
         -- ile nieruchomości (rekordów) obejmuje akt notarialny (klucz aktu, wszystkie warstwy)
         count(*) OVER (PARTITION BY deed_key) AS deed_objects,
         -- ile lokali w tym samym akcie i transakcji dzieli tę samą NIER_CENA bez własnej ceny lokalu
         count(*) FILTER (WHERE obj_price IS NULL OR obj_price <= 0)
           OVER (PARTITION BY layer, deed_key, tran_id, nier_price) AS nier_shared
  FROM rcn_rec r
),
p AS (
  SELECT d.*,
         CASE
           WHEN obj_price > 0 THEN obj_price                                  -- LOK_/BUD_/DZI_CENA_BRUTTO
           WHEN nier_price > 0 AND nier_shared <= 1 THEN nier_price           -- NIER_CENA_BRUTTO
           WHEN deed_objects = 1 AND price_total > 0 THEN price_total         -- jedyna nieruchomość w akcie
           WHEN deed_objects > 1 AND price_total > 0 THEN NULL                -- pakiet – nie da się rozdzielić
           ELSE coalesce(obj_price, nier_price, price_total)                  -- 0 / 1 zł / brak
         END AS price_raw,
         coalesce(coalesce(obj_price, 0) <= 0
           AND NOT coalesce(nier_price > 0 AND nier_shared <= 1, false)
           AND deed_objects > 1 AND price_total > 0, false) AS is_package
  FROM d
),
q AS (
  SELECT p.*,
         CASE WHEN abs(price_raw) < 1e13 THEN round(price_raw, 2) END AS price,
         CASE WHEN area_m2 > 0 AND area_m2 < 1e11 THEN round(area_m2, 2) END AS area
  FROM p
),
s AS (
  SELECT q.*,
         CASE WHEN price > 0 AND area >= 1 THEN
           CASE WHEN price / area < 1e9 THEN round(price / area, 2) END
         END AS ppm2,
         -- cena całego aktu przypisana jednej z kilku nieruchomości (suma cen > cena aktu)
         coalesce(deed_objects > 1 AND price = price_total
           AND sum(price) OVER (PARTITION BY deed_key) > price_total * 1.01, false) AS is_copied_total
  FROM q
)
SELECT s.*,
       array_to_string(ARRAY[
         CASE WHEN price IS NULL AND NOT is_package THEN 'brak_ceny' END,
         CASE WHEN is_package OR is_copied_total THEN 'pakiet' END,
         CASE WHEN price < ${n(rules.minPrice)} THEN 'cena_niska' END,
         CASE WHEN dok_date > current_date THEN 'data_przyszla' END,
         CASE WHEN dok_date < ${lit(rules.minDate)}::date THEN 'data_stara' END,
         CASE WHEN kind IS NOT NULL AND kind NOT IN (${kinds}) THEN 'nierynkowa' END,
         CASE WHEN share_ratio < 1 THEN 'udzial' END,
         CASE
           WHEN ppm2 IS NULL THEN NULL
           WHEN property_type = 'lokal'   AND ppm2 < ${lokLo} THEN 'cena_m2_niska'
           WHEN property_type = 'lokal'   AND ppm2 > ${lokHi} THEN 'cena_m2_wysoka'
           WHEN property_type = 'budynek' AND ppm2 < ${budLo} THEN 'cena_m2_niska'
           WHEN property_type = 'budynek' AND ppm2 > ${budHi} THEN 'cena_m2_wysoka'
           WHEN property_type = 'dzialka' AND ppm2 < ${dzLo} THEN 'cena_m2_niska'
           WHEN property_type = 'dzialka' AND ppm2 > ${dzHi} THEN 'cena_m2_wysoka'
         END,
         CASE WHEN property_type = 'lokal' AND (area < ${areaLo} OR area > ${areaHi}) THEN 'powierzchnia' END
       ], ',') AS reasons
FROM s`;
}

const SQL_INSERT = String.raw`
INSERT INTO transactions (
  layer, source_key, property_type, teryt, tran_id, deed_key, transaction_date, transaction_kind,
  market, property_kind, right_kind, share, function, price, price_total, area_m2, price_per_m2,
  rooms, floor, address, parcel_numbers, zoning, geom, is_outlier, outlier_reason, version_ts, built_at)
SELECT f.layer, f.source_key, f.property_type, f.teryt, f.tran_id, f.deed_key, f.dok_date, f.kind,
       f.market, f.property_kind, f.right_kind, f.share, f.function, f.price,
       CASE WHEN abs(f.price_total) < 1e13 THEN round(f.price_total, 2) END,
       f.area, f.ppm2,
       CASE WHEN f.rooms BETWEEN 0 AND 100 THEN f.rooms END,
       CASE WHEN f.floor BETWEEN -5 AND 200 THEN f.floor END,
       a.label, f.parcel_numbers, f.zoning, f.geom,
       f.reasons <> '', nullif(f.reasons, ''), f.version_ts, now()
FROM rcn_final f
LEFT JOIN rcn_addr a ON a.raw = f.address_raw
WHERE f.dok_date IS NOT NULL AND f.geom IS NOT NULL`;

const SQL_RECTS = `
CREATE TEMP TABLE rcn_rects ON COMMIT DROP AS
SELECT ST_MakeEnvelope(e1, n1, e2, n2, 2180) AS g
FROM unnest($1::float8[], $2::float8[], $3::float8[], $4::float8[]) AS u(n1, e1, n2, e2)`;

/**
 * Usuwa z rcn_raw obiekty, których nie było w ostatniej odpowiedzi WFS dla prostokątów z rcn_rects.
 * To konieczne: gdy powiat publikuje nową wersję danych, GUGiK nadaje wszystkim jego obiektom nowe gid,
 * więc sam upsert zostawiałby stare wiersze obok nowych.
 */
async function pruneRaw(client, { layers, from, to = null, teryt = null, before }) {
  const { rowCount } = await client.query(
    `DELETE FROM rcn_raw r USING rcn_rects b
     WHERE r.geom && b.g AND ST_Intersects(r.geom, b.g)
       AND r.fetched_at < $1::timestamptz AND r.layer = ANY($2::text[])
       AND r.props->>'DOK_DATA' >= $3 AND ($4::text IS NULL OR r.props->>'DOK_DATA' <= $4)
       AND ($5::text IS NULL OR r.teryt = $5)`,
    [before, layers, from, to, teryt],
  );
  return rowCount;
}

/**
 * Przebudowuje tabelę transactions z rcn_raw.
 * @param {import('pg').Pool} pool
 * @param {object} [o]
 * @param {object} [o.fetched]  świeżo pobrany obszar: { rects, layers, from, to, teryt, before } – przed przebudową
 *   usuwamy z rcn_raw obiekty z tych prostokątów, których pobieranie rozpoczęte w chwili `before` nie zwróciło
 * @param {boolean} [o.scoped]  przebuduj tylko akty z obiektami w fetched.rects (domyślnie całą tabelę)
 * @returns {Promise<{ built: number, pruned: number, skipped?: object, byType?: object[], byReason?: object[] }>}
 *   podsumowania (byType, byReason, skipped) tylko przy pełnej przebudowie
 */
export async function runBuild(pool, { log = () => {}, rules = OUTLIER_RULES, fetched = null, scoped = false } = {}) {
  if (scoped && !fetched) throw new Error('runBuild: scoped wymaga fetched');
  const client = await pool.connect();
  const t0 = Date.now();
  const step = (msg) => log(`  ${msg} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [BUILD_LOCK]);
    await client.query(SQL_HELPERS);
    let pruned = 0;
    if (fetched) {
      const { rects } = fetched;
      await client.query(SQL_RECTS, ['minN', 'minE', 'maxN', 'maxE'].map((k) => rects.map((r) => r[k])));
      if (scoped) {
        await client.query(`CREATE TEMP TABLE rcn_scope ON COMMIT DROP AS
          SELECT DISTINCT ${deedHashSql('r.')} AS deed FROM rcn_raw r JOIN rcn_rects b ON r.geom && b.g`);
        await client.query('ANALYZE rcn_scope');
        // klucze liczymy przed usunięciem: rekord mógł powstać z obiektu, którego zaraz nie będzie
        await client.query(`CREATE TEMP TABLE rcn_old ON COMMIT DROP AS
          SELECT r.layer || ':' || r.gid AS source_key
          FROM rcn_raw r JOIN rcn_scope s ON s.deed = ${deedHashSql('r.')}`);
      }
      pruned = await pruneRaw(client, fetched);
      if (pruned) step(`usunięto nieaktualne obiekty (${pruned})`);
    }
    await client.query(sqlStage(scoped));
    step('rcn_raw -> wiersze z typami');
    await client.query(SQL_RECORDS);
    step('wiersze -> nieruchomości (deduplikacja, grupowanie)');
    await client.query(sqlFinal(rules));
    step('ceny, cena za m², wartości odstające');

    // Adresy formatujemy w JS (ta sama funkcja co w testach), potem łączymy w SQL.
    await client.query('CREATE TEMP TABLE rcn_addr (raw text PRIMARY KEY, label text) ON COMMIT DROP');
    const { rows: addrRows } = await client.query(
      'SELECT DISTINCT address_raw FROM rcn_final WHERE address_raw IS NOT NULL',
    );
    const raws = addrRows.map((r) => r.address_raw);
    for (let i = 0; i < raws.length; i += 5000) {
      const chunk = raws.slice(i, i + 5000);
      await client.query('INSERT INTO rcn_addr (raw, label) SELECT * FROM unnest($1::text[], $2::text[])', [
        chunk,
        chunk.map((r) => formatAddress(r)),
      ]);
    }
    step(`adresy (${raws.length})`);

    const { rows: skippedRows } = await client.query(`
      SELECT count(*) FILTER (WHERE dok_date IS NULL) AS no_date,
             count(*) FILTER (WHERE geom IS NULL)     AS no_geom
      FROM rcn_final`);
    await client.query(
      scoped
        ? 'DELETE FROM transactions t USING rcn_old o WHERE t.source_key = o.source_key'
        : 'DELETE FROM transactions',
    );
    const ins = await client.query(SQL_INSERT);
    step(`zapis do transactions (${ins.rowCount})`);
    if (scoped) {
      await client.query('COMMIT');
      return { built: ins.rowCount, pruned };
    }

    const { rows: byType } = await client.query(`
      SELECT property_type, count(*) AS total,
             count(*) FILTER (WHERE NOT is_outlier) AS ok,
             count(*) FILTER (WHERE price_per_m2 IS NOT NULL AND NOT is_outlier) AS ok_with_ppm2
      FROM transactions GROUP BY 1 ORDER BY 1`);
    const { rows: byReason } = await client.query(`
      SELECT property_type, reason, count(*) AS count
      FROM transactions, unnest(string_to_array(outlier_reason, ',')) AS reason
      GROUP BY 1, 2 ORDER BY 1, 3 DESC`);
    await client.query('COMMIT');
    await client.query('ANALYZE transactions').catch(() => {});
    return { built: ins.rowCount, pruned, skipped: skippedRows[0], byType, byReason };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
