-- Schemat bazy wyceniarki (PostgreSQL 16 + PostGIS).
-- Wykonywany automatycznie przy PIERWSZYM starcie kontenera db (pusty wolumen).
--
-- Przepływ danych:
--   WFS GUGiK (GML, EPSG:2180)  --fetch-->  rcn_raw  --build-->  transactions  --> API
--
--   rcn_raw       – surowe obiekty z WFS, 1 wiersz = 1 obiekt WFS (layer, gid), bez interpretacji.
--   transactions  – oczyszczone, znormalizowane transakcje, z których liczy API.
--                   1 wiersz = 1 nieruchomość sprzedana w danej transakcji (lokal / budynek / działka).

CREATE EXTENSION IF NOT EXISTS postgis;

-- ---------------------------------------------------------------------------
-- Surowe dane z WFS
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rcn_raw (
    layer        text        NOT NULL CHECK (layer IN ('lokale', 'budynki', 'dzialki')),
    gid          bigint      NOT NULL,              -- atrybut gid z WFS (unikalny w warstwie)
    teryt        text,                              -- 4-cyfrowy kod powiatu
    props        jsonb       NOT NULL,              -- wszystkie atrybuty obiektu (nazwy jak w WFS)
    geom         geometry(Geometry, 2180),          -- geometria w EPSG:2180 (x = easting, y = northing)
    fetched_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (layer, gid)
);
CREATE INDEX IF NOT EXISTS rcn_raw_geom_idx ON rcn_raw USING gist (geom);
CREATE INDEX IF NOT EXISTS rcn_raw_tran_idx ON rcn_raw ((props ->> 'TRAN_LOKALNY_ID_IIP'));

-- ---------------------------------------------------------------------------
-- Transakcje gotowe do analizy (kontrakt dla API – nie zmieniać kolumn bez uzgodnienia)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS transactions (
    id                bigserial PRIMARY KEY,
    layer             text    NOT NULL CHECK (layer IN ('lokale', 'budynki', 'dzialki')),
    source_key        text    NOT NULL UNIQUE,      -- stabilny klucz rekordu, np. 'lokale:53964986'
    property_type     text    NOT NULL CHECK (property_type IN ('lokal', 'budynek', 'dzialka')),
    teryt             text,
    tran_id           text,                         -- TRAN_LOKALNY_ID_IIP
    deed_key          text,                         -- teryt|DOK_OZNACZENIE|DOK_DATA|TRAN_CENA_BRUTTO
    transaction_date  date    NOT NULL,             -- DOK_DATA
    transaction_kind  text,                         -- TRAN_RODZAJ_TRANS (np. wolnyRynek)
    market            text    CHECK (market IN ('pierwotny', 'wtorny')),
    property_kind     text,                         -- NIER_RODZAJ
    right_kind        text,                         -- NIER_PRAWO
    share             text,                         -- NIER_UDZIAL (np. '1/1')
    function          text,                         -- LOK_FUNKCJA / BUD_RODZAJ / DZI_SPOSOB_UZYT
    price             numeric(16, 2),               -- cena przypisana do tej nieruchomości (zł brutto)
    price_total       numeric(16, 2),               -- TRAN_CENA_BRUTTO – cena całej transakcji
    area_m2           numeric(14, 2),               -- pow. użytkowa (lokal/budynek) lub pow. działki w m²
    price_per_m2      numeric(12, 2),               -- price / area_m2, NULL gdy nie da się policzyć
    rooms             integer,
    floor             integer,
    address           text,                         -- czytelny adres, np. 'ul. Złota 44, Warszawa'
    parcel_numbers    text,                         -- numery działek (dla działek), po przecinku
    zoning            text,                         -- DZI_PRZEZN_WMPZP
    geom              geometry(Point, 4326) NOT NULL, -- punkt (lokal) albo punkt wewnątrz poligonu
    is_outlier        boolean NOT NULL DEFAULT false, -- true = wykluczyć ze statystyk i list
    outlier_reason    text,
    version_ts        timestamptz,                  -- TRAN_WERSJA_ID
    built_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS transactions_geog_idx ON transactions USING gist ((geom::geography));
CREATE INDEX IF NOT EXISTS transactions_geom_idx ON transactions USING gist (geom);
CREATE INDEX IF NOT EXISTS transactions_type_date_idx ON transactions (property_type, transaction_date);
CREATE INDEX IF NOT EXISTS transactions_tran_idx ON transactions (tran_id);

-- ---------------------------------------------------------------------------
-- Dziennik importów
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ingest_runs (
    id            bigserial PRIMARY KEY,
    started_at    timestamptz NOT NULL DEFAULT now(),
    finished_at   timestamptz,
    status        text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'error')),
    area          text,                -- np. 'warszawa' albo 'bbox:...'
    layers        text[],
    params        jsonb,
    fetched       integer DEFAULT 0,   -- ile obiektów pobrano z WFS
    built         integer DEFAULT 0,   -- ile rekordów zbudowano w transactions
    error         text
);
