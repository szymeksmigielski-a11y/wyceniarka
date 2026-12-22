# Kontrakt API (wersja 0.1)

Backend: Express, port 3000 w kontenerze. Frontend (nginx) przekazuje `/api/*` do backendu,
więc frontend zawsze woła ścieżki względne, np. `fetch('/api/valuation?...')`.

Wszystkie odpowiedzi to JSON (UTF-8). Błędy: kod 4xx/5xx i `{ "error": "opis po polsku" }`.
Współrzędne zawsze w WGS84 (EPSG:4326), `lat`/`lon` w stopniach dziesiętnych.

## Typy nieruchomości (`type`)

| wartość    | znaczenie                                  | powierzchnia (`area_m2`)       |
|------------|--------------------------------------------|--------------------------------|
| `lokal`    | lokal (mieszkanie, lokal użytkowy)         | powierzchnia użytkowa lokalu   |
| `budynek`  | nieruchomość zabudowana (dom, budynek)     | powierzchnia użytkowa budynku  |
| `dzialka`  | nieruchomość gruntowa (działka)            | powierzchnia działki           |

---

## `GET /api/health`
`200 { "status": "ok", "db": true }` (lub `db: false` i kod 503, gdy baza nie odpowiada).

## `GET /api/geocode?q=<adres>`
Zamienia adres na współrzędne. Zwraca do 5 propozycji.
Źródło: usługa UUG GUGiK, a gdy nic nie znajdzie – Nominatim (OSM).
`mode=suggest` (podpowiedzi w trakcie pisania) pyta wyłącznie UUG, bo polityka Nominatim zabrania autouzupełniania.
```json
{ "results": [ { "label": "ul. Marszałkowska 10, 00-001 Warszawa", "lat": 52.2297, "lon": 21.0122 } ] }
```

## `POST /api/areas`
Dba o to, żeby dane miejsca były w bazie. Frontend woła go przed każdą wyceną; brakujące dane backend
zaczyna pobierać z WFS w tle. Samo `/api/valuation` niczego nie pobiera – liczy z tego, co jest w bazie.

Treść (JSON): `{ "bbox": [minLon, minLat, maxLon, maxLat] }` (maks. 25 km² i 10 km długości)
albo `{ "lat": 52.23, "lon": 21.01, "radius": 1000 }` (100–5000 m).

Odpowiedź `200` (dane są) albo `202` (trwa pobieranie):
```json
{
  "status": "fetching",
  "tiles": { "total": 6, "missing": 4, "stale": 2 },
  "oldest_fetched_at": "2026-11-02T10:00:00Z",
  "has_transactions": null,
  "job": { "id": "…", "status": "running", "progress": 0.45, "fetched": 1234, "error": null },
  "refresh": null
}
```
- `status`: `ready` – można liczyć; `fetching` – trzeba poczekać na `job`.
- `tiles` – kwadraty siatki 1 × 1 km: wszystkie, brakujące, starsze niż `RCN_MAX_AGE_DAYS`.
- `refresh` – zadanie odświeżające stare dane w tle. Nie trzeba na nie czekać.
- `has_transactions` – czy w tym miejscu jest w bazie jakakolwiek transakcja (`null`, gdy trwa pobieranie).
  `false` oznacza, że nic tu nie sprzedano albo powiat nie udostępnia danych.
- `503`, gdy w kolejce czeka już 10 obszarów.

## `GET /api/areas/jobs/:id`
Postęp zadania, w kształcie jak `job` powyżej. `status`: `queued`, `running`, `done`, `error` (wtedy `error` = opis).
`404`, gdy zadania nie ma: skończyło się ponad 10 minut temu albo API uruchomiono ponownie.

## `GET /api/valuation`
Główny endpoint wyceniarki. Miejsce to punkt z promieniem albo prostokąt `bbox`.

Parametry:

| parametr  | wymagany | domyślnie | opis |
|-----------|----------|-----------|------|
| `lat`,`lon` | tak, bez `bbox` | – | punkt wyceny |
| `bbox`    | zamiast `lat`,`lon`,`radius` | – | zaznaczony obszar: `minLon,minLat,maxLon,maxLat` (maks. 25 km² i 10 km długości) |
| `type`    | tak      | –         | `lokal` \| `budynek` \| `dzialka` |
| `radius`  | nie      | `1000`    | promień w metrach (100–5000) |
| `years`   | nie      | `3`       | ile lat wstecz (1–10) |
| `area`    | nie      | –         | powierzchnia wycenianej nieruchomości w m²; gdy podana, zwracamy szacunek wartości i dobieramy transakcje o zbliżonej powierzchni (±50%) |
| `market`  | nie      | wszystkie | `pierwotny` \| `wtorny` (tylko dla `lokal`) |

Odpowiedź `200`:
```json
{
  "query":  { "lat": 52.23, "lon": 21.01, "radius": 1000, "bbox": null, "type": "lokal", "years": 3, "area": 55, "market": null },
  "stats": {
    "count": 132,
    "median_price_per_m2": 16850,
    "p25_price_per_m2": 14900,
    "p75_price_per_m2": 18900,
    "mean_price_per_m2": 17010,
    "min_date": "2023-01-04",
    "max_date": "2025-11-28"
  },
  "estimate": { "low": 819500, "median": 926750, "high": 1039500 },
  "trend": [ { "period": "2023-Q1", "median_price_per_m2": 15100, "count": 9 } ],
  "transactions": [
    {
      "id": 123,
      "date": "2025-10-02",
      "price": 950000,
      "area_m2": 54.3,
      "price_per_m2": 17495,
      "market": "wtorny",
      "rooms": 3,
      "floor": 4,
      "address": "ul. Hoża 5, Warszawa",
      "distance_m": 340,
      "lat": 52.2281,
      "lon": 21.0150
    }
  ]
}
```
- `estimate` = `area` × (`p25`, mediana, `p75`) ceny za m², zaokrąglone do pełnych złotych.
  Jest `null`, gdy nie podano `area` albo `count < 5`.
- `stats.*` są `null`, gdy `count = 0`. `stats.count` to liczba wszystkich pasujących transakcji
  (może być większa niż długość `transactions`).
- `trend` – mediana ceny za m² w kwartałach (`YYYY-Qn`), posortowane rosnąco, tylko kwartały z ≥ 1 transakcją.
- `transactions` – maks. 200 najbliższych transakcji spełniających filtry (wybór po odległości),
  w odpowiedzi posortowane od najnowszej. Dla `bbox`: maks. 1000 najnowszych, bez `distance_m` (`null`),
  a w `query` puste są `lat`, `lon` i `radius`.
- Statystyki, trend i lista biorą pod uwagę **tylko** transakcje z `is_outlier = false` i `price_per_m2 > 0`.
- Dla `type=lokal` brane są tylko lokale mieszkalne (`function = 'mieszkalna'`).
- Pola mogą być `null`, gdy źródło ich nie podaje (`rooms`, `floor`, `market`, `address`).
- `type=budynek`: w danych RCN powierzchnia użytkowa budynków jest rzadko podawana, więc transakcji
  z ceną za m² bywa mało – to oczekiwane.

## `GET /api/transactions`
Transakcje do narysowania na mapie.

Parametry: `bbox=minLon,minLat,maxLon,maxLat` (wymagany, maks. ok. 0.2° × 0.2°), `type` (opcjonalny),
`years` (domyślnie 3), `limit` (domyślnie 1000, maks. 5000).

Odpowiedź: GeoJSON `FeatureCollection`, `properties` jak element `transactions` powyżej (bez `distance_m`).

## `GET /api/coverage`
Jakie dane są w bazie – do wyświetlenia informacji „dane dla: …”.
```json
{
  "total": 48211,
  "by_type": [ { "type": "lokal", "count": 40000, "min_date": "2019-01-02", "max_date": "2025-11-28" } ],
  "bbox": [20.85, 52.10, 21.27, 52.37],
  "last_ingest": "2026-12-15T10:00:00Z"
}
```
Pusta baza: `{ "total": 0, "by_type": [], "bbox": null, "last_ingest": null }`.
Liczone są tylko rekordy z `is_outlier = false`. `last_ingest` = `finished_at` ostatniego udanego importu.
