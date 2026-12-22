# Wyceniarka – ile to naprawdę jest warte?

Aplikacja webowa, która szacuje wartość mieszkania, domu lub działki na podstawie **rzeczywistych cen
transakcyjnych** z Rejestru Cen Nieruchomości (RCN), udostępnianego przez GUGiK jako dane otwarte (usługa WFS).

Użytkownik zaznacza obszar na mapie, wpisuje adres albo klika punkt i dostaje:
- transakcje z tego miejsca z ostatnich 1–5 lat,
- medianę ceny za m² i przedział (25–75% transakcji),
- wykres zmian cen w czasie.

Działa w całej Polsce: jeśli danych wybranego miejsca nie ma w bazie, backend sam pobiera je z WFS.

## Architektura

| usługa     | technologia                 | port (host) |
|------------|-----------------------------|-------------|
| `db`       | PostgreSQL 16 + PostGIS 3.4 | 5433        |
| `backend`  | Node.js 24 + Express 5      | 3000        |
| `frontend` | nginx + HTML/JS (Leaflet, Chart.js) | 8080 |

- `db/init/` – schemat bazy, wykonywany przy pierwszym starcie kontenera.
- `backend/src/` – API (`server.js`, `routes/`) oraz import danych z WFS (`ingest/`).
- `frontend/public/` – statyczny frontend; nginx przekazuje `/api/*` do backendu.
- `docs/API.md` – kontrakt API.

## Uruchomienie

```powershell
docker compose up -d --build
```

Aplikacja: http://localhost:8080

## Skąd biorą się dane

Baza startuje pusta i wypełnia się sama. Polska jest podzielona na kwadraty 1 × 1 km, a tabela `wfs_tiles` pamięta,
które z nich i kiedy pobrano:

| kwadrat | co się dzieje |
|---|---|
| pobrany w ciągu ostatnich 30 dni | wynik prosto z bazy |
| pobrany dawniej | wynik z bazy od razu, a w tle odświeżenie z WFS |
| niepobrany | pobranie z WFS z paskiem postępu, zapis w bazie i wynik |

Zaznaczony obszar może mieć do 25 km² i 10 km długości. Próg 30 dni zmienia zmienna `RCN_MAX_AGE_DAYS` w `.env`.

### Import całego miasta (opcjonalnie)

Żeby nie czekać przy pierwszym zapytaniu, można od razu pobrać większy obszar. Import korzysta z tej samej usługi
WFS GUGiK (`https://mapy.geoportal.gov.pl/wss/service/rcn`), zapisuje surowe obiekty w `rcn_raw`, a potem buduje
oczyszczoną tabelę `transactions` (z oznaczonymi wartościami odstającymi). Warszawa z ostatnich 5 lat to kilka minut.

```powershell
docker compose run --rm backend npm run ingest -- --area warszawa
```

```powershell
docker compose run --rm backend npm run ingest -- --area krakow
```

Wszystkie opcje: `npm run ingest -- --help`. Szczegóły (reguły czyszczenia danych, ograniczenia):
[backend/src/ingest/README.md](backend/src/ingest/README.md).

## Testy

```powershell
cd backend; npm test
```

Testy API korzystają z osobnej bazy `rcn_test` w tym samym kontenerze.

## Ograniczenia danych

- Ok. 20 z 380 powiatów nie udostępnia danych w krajowej usłudze – aplikacja pokaże tam brak transakcji.
- Dla domów (`budynek`) RCN rzadko podaje powierzchnię użytkową, więc wyceny za m² są tu słabe.
- Ostatnie miesiące są niepełne – powiaty uzupełniają rejestr z opóźnieniem.
- Ceny „pakietowe” (kilka lokali w jednym akcie za jedną cenę) są oznaczane jako odstające, a nie dzielone.

## Źródło danych

Rejestr Cen Nieruchomości, Główny Urząd Geodezji i Kartografii (dane otwarte).
Wyniki mają charakter orientacyjny i nie są operatem szacunkowym.
