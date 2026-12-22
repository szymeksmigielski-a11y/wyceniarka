# Import danych z Rejestru Cen Nieruchomości (RCN)

Moduł pobiera transakcje z usługi WFS GUGiK i buduje z nich tabelę `transactions`, z której liczy API.

```
WFS GUGiK (GML 3.2, EPSG:2180) --fetch--> rcn_raw --build--> transactions --> API
```

## Uruchomienie

Z katalogu `backend/` (baza z `docker compose`, port 5433 na hoście – domyślny `DATABASE_URL`):

```powershell
npm run ingest -- --help
npm run ingest -- --area warszawa                     # Warszawa, ostatnie ~5 lat, wszystkie warstwy
npm run ingest -- --area krakow --from 2023-01-01
npm run ingest -- --area warszawa --bbox 485000,635000,487500,637500   # tylko fragment
npm run ingest -- --build-only                        # tylko przebudowa transactions z rcn_raw
```

W kontenerze (adres bazy z `docker-compose.yml`):

```powershell
docker compose run --rm backend npm run ingest -- --area krakow
```

| opcja | znaczenie |
|---|---|
| `--area warszawa\|krakow` | obszar predefiniowany (prostokąt EPSG:2180, z fragmentami sąsiednich gmin) |
| `--bbox N1,E1,N2,E2` | własny prostokąt w EPSG:2180, **najpierw northing, potem easting** |
| `--teryt 1465` | tylko transakcje z jednego powiatu (obszar nie jest wtedy oznaczany jako pobrany) |
| `--from RRRR-MM-DD` | od daty aktu (domyślnie 1 stycznia sprzed 5 lat) |
| `--to RRRR-MM-DD` | do daty aktu (domyślnie bez ograniczenia) |
| `--layers lokale,budynki,dzialki` | warstwy (domyślnie wszystkie) |
| `--tile 2500` | bok kafla w metrach |
| `--concurrency 3` | równoległe zapytania do WFS (1–4) |
| `--fetch-only` / `--build-only` | tylko jeden z kroków |

Kod wyjścia: `0` – OK, `1` – błąd (także gdy część kafli nie dała się pobrać), `2` – błędne opcje.
Każde uruchomienie jest zapisywane w `ingest_runs` (parametry, liczba pobranych obiektów i zbudowanych
rekordów, błąd). Import jest idempotentny – można go po prostu powtórzyć.

Import bez `--teryt`, `--to` i `--layers` oznacza kwadraty leżące w całości w obszarze jako pobrane (`wfs_tiles`),
więc aplikacja nie pobiera ich drugi raz.

## Pobieranie na żądanie

API (`src/lib/area-service.js`) używa tych samych kroków dla obszaru wskazanego na mapie:

1. `grid.js` zamienia obszar na kwadraty 1 × 1 km (EPSG:2180) i sprawdza w `wfs_tiles`, których brakuje
   (nie pobrano, albo pobrano za krótki okres) i które są starsze niż `RCN_MAX_AGE_DAYS` (domyślnie 30 dni).
2. Brakujące kwadraty są łączone w prostokąty do 2 × 2 km i pobierane (`fetch.js`). Zadania idą po kolei.
3. `build.js` przebudowuje tylko akty mające obiekt w pobranych prostokątach. Akt przebudowujemy w całości,
   bo cena nieruchomości zależy od tego, ile ich w nim jest. Wynik jest taki sam jak przy pełnej przebudowie.
4. Kwadraty trafiają do `wfs_tiles`. Gdy choć jedna warstwa prostokąta się nie pobrała, jego kwadraty nie są
   oznaczane i następne zapytanie spróbuje ponownie.

Zmienne środowiskowe: `DATABASE_URL`, `RCN_WFS_URL` (domyślnie `https://mapy.geoportal.gov.pl/wss/service/rcn`),
`RCN_MAX_AGE_DAYS`.

## Pliki

| plik | rola |
|---|---|
| `config.js` | adres WFS, rozmiary stron, limity, obszary predefiniowane (prostokąty N/E) |
| `wfs.js` | filtr FES 2.0, URL-e GetFeature, `hits`, stronicowanie, ponowienia z wykładniczym opóźnieniem, limit czasu |
| `gml.js` | GML 3.2 → `{ layer, gid, teryt, props, wkt }` (Point, Polygon, MultiSurface z otworami, Surface) |
| `tiles.js` | podział obszaru na kafle, parsowanie `--bbox` |
| `grid.js` | siatka kwadratów 1 × 1 km i ewidencja pobranych (`wfs_tiles`) |
| `fetch.js` | kafel × warstwa → `hits` → strony → upsert do `rcn_raw` |
| `build.js` | SQL: `rcn_raw` → `transactions` (normalizacja, deduplikacja, wartości odstające) |
| `address.js` | `MSC:Warszawa;UL:ulica Hoża;NR_PORZ:5` → `ul. Hoża 5, Warszawa` |
| `options.js`, `cli.js` | linia poleceń |

## Jak działa pobieranie (fetch)

* Usługa: MapServer, WFS 2.0.0, warstwy `ms:lokale` (punkty), `ms:budynki` (MultiSurface), `ms:dzialki` (Polygon).
* Tylko GML 3.2 i tylko EPSG:2180 (reprojekcja po stronie serwera nie działa).
* **Kolejność osi**: w EPSG:2180 serwer oczekuje i zwraca `northing easting` (w BBOX i w `gml:pos`/`gml:posList`).
  Parser zamienia każdą parę – w bazie `x = easting`, `y = northing` (centrum Warszawy ≈ x 637100, y 486600).
* Filtr FES 2.0 w parametrze `FILTER` (GET). Serwer zwraca HTTP 500 dla **każdego** znaku spoza ASCII,
  więc filtr jest sprawdzany przed wysłaniem, a BBOX jest wewnątrz filtra (`fes:BBOX` na `GEOMETRIA`).
  Warunki: `BBOX(kafel) AND DOK_DATA >= from [AND DOK_DATA <= to] AND TERYT = kod` oraz
  * `budynki`: `NIER_RODZAJ IN (nieruchomoscGruntowaZabudowana, nieruchomoscBudynkowa)`,
  * `dzialki`: `NIER_RODZAJ = nieruchomoscGruntowaNiezabudowana`.

  Ta sama sprzedaż mieszkania występuje też w warstwach budynki i dzialki (z `NIER_RODZAJ = nieruchomoscLokalowa`)
  – tych wierszy nie pobieramy, żeby nie liczyć jednej sprzedaży kilka razy.
* Stronicowanie: najpierw `RESULTTYPE=hits` (`numberMatched`), potem `COUNT=1000`, `STARTINDEX += 1000`,
  `SORTBY=gid ASC`. Link `next` jest ignorowany (bywa błędny). Obiekty bez geometrii są liczone przez `hits`,
  ale nigdy nie są zwracane – dlatego filtr przestrzenny jest obowiązkowy.
* Obszar dzielony jest na kafle (domyślnie 2,5 km); kafel z ponad 10 000 obiektów jest dzielony na 4
  (głębokie `STARTINDEX` są wolniejsze). Obiekty na granicy kafli przychodzą dwa razy – zapis to upsert
  `ON CONFLICT (layer, gid) DO UPDATE`.
* Grzecznie dla serwera: maks. 4 równoległe zapytania (domyślnie 3), limit 120 s na zapytanie, do 5 ponowień
  (1 s, 2 s, 4 s, … + losowy rozrzut) po błędach sieci, HTTP 5xx/429/408 i przejściowych wyjątkach OWS
  (`OperationProcessingFailed`, serwer zgłasza je z kodem HTTP 403). Kafel, który się nie udał, jest
  raportowany na końcu, a import kończy się kodem 1 (pozostałe dane zostają zapisane).
* `rcn_raw.props` zawiera wszystkie atrybuty jako tekst (puste elementy → `null`), także `DOK_TWORCA`
  (nazwiska notariuszy) – ta kolumna **nie** jest kopiowana do `transactions`.

## Jak działa przebudowa (build)

Całość w jednej transakcji bazy: `DELETE FROM transactions` + `INSERT … SELECT` (API do końca widzi stare dane).
Import przebudowuje całą tabelę z całego `rcn_raw`, pobieranie na żądanie tylko akty z pobranego obszaru.

Najpierw z `rcn_raw` usuwane są obiekty z pobranego obszaru, których WFS już nie zwrócił. To konieczne: gdy powiat
publikuje dane na nowo, GUGiK nadaje **wszystkim** jego obiektom nowe `gid` (Kraków po tygodniu nie miał ani jednego
starego), więc sam upsert podwajałby dane. Funkcje pomocnicze
(bezpieczne rzutowanie liczb, dat, udziałów) są tworzone w `pg_temp` – w bazie nic po nich nie zostaje.

### Klucze

* **Akt (deed_key)**: `TERYT|DOK_OZNACZENIE|DOK_DATA|TRAN_CENA_BRUTTO`.
  Kraków nadaje jeden `TRAN_LOKALNY_ID_IIP` wszystkim wierszom aktu, Warszawa – każdej nieruchomości osobny,
  więc liczba nieruchomości w akcie jest liczona po kluczu aktu, a nie po id transakcji.
* **Liczba nieruchomości w akcie** = liczba rekordów `transactions` o tym samym `deed_key` (wszystkie typy).
  Uwaga: liczone są tylko obiekty z zaimportowanego obszaru i warstw.

### Lokal (`lokale`, `property_type = 'lokal'`)

* Tylko wiersze z `NIER_RODZAJ = nieruchomoscLokalowa` (albo pustym).
* Deduplikacja: ten sam lokal (`LOK_ID_LOKALU`) w tym samym akcie (`TERYT`, `DOK_OZNACZENIE`, `DOK_DATA`)
  bywa zarejestrowany dwukrotnie pod różnymi id transakcji – zostaje wersja o najnowszym `TRAN_WERSJA_ID`.
* Cena (`price`), w kolejności:
  1. `LOK_CENA_BRUTTO`, jeśli > 0,
  2. `NIER_CENA_BRUTTO`, jeśli > 0 i nie jest współdzielona przez kilka lokali bez własnej ceny
     (ten sam akt, to samo id transakcji, ta sama `NIER_CENA_BRUTTO`),
  3. `TRAN_CENA_BRUTTO`, jeśli > 0 i akt obejmuje dokładnie jedną nieruchomość,
  4. w przeciwnym razie: przy kilku nieruchomościach w akcie – brak ceny (powód `pakiet`),
     przy jednej – pierwsza niepusta z powyższych (np. 0 albo 1 zł → `cena_niska`).
* `area_m2` = `LOK_POW_UZYT`; `rooms` = `LOK_LICZBA_IZB` (0–100); `floor` = `LOK_NR_KOND` (−5…200);
  `function` = `LOK_FUNKCJA` (`mieszkalna`, `garaz`, `handlowoUslugowa`, `biurowa`, `inna`, …).
* `market`: `rynekPierwotny` → `pierwotny`, `rynekWtorny` → `wtorny`.
* `geom` = punkt lokalu w EPSG:4326, `source_key` = `lokale:<gid>`.

### Budynek (`budynki`, `property_type = 'budynek'`)

* Tylko `NIER_RODZAJ` ∈ {`nieruchomoscGruntowaZabudowana`, `nieruchomoscBudynkowa`}.
* Jeden rekord na nieruchomość w transakcji: wiersze grupowane po (akt, `TRAN_LOKALNY_ID_IIP`,
  `NIER_CENA_BRUTTO`), każdy budynek (`BUD_ID_BUDYNKU`) liczony raz. Ten sam zestaw budynków w tym samym
  akcie zarejestrowany pod dwoma id transakcji → zostaje najnowsza wersja.
* Cena: suma `BUD_CENA_BRUTTO` (gdy podana dla wszystkich budynków) → `NIER_CENA_BRUTTO` → `TRAN_CENA_BRUTTO`
  (tylko gdy akt obejmuje jedną nieruchomość) – reguły jak dla lokalu.
* `area_m2` = suma `BUD_POW_UZYT`, ale tylko gdy podana dla wszystkich budynków (zwykle jej nie ma →
  `price_per_m2 = NULL`). `function` = `BUD_RODZAJ` największego budynku.
* `geom` = `ST_PointOnSurface` sumy obrysów → EPSG:4326, `source_key` = `budynki:<najmniejszy gid>`.

### Działka (`dzialki`, `property_type = 'dzialka'`)

* Tylko `NIER_RODZAJ = nieruchomoscGruntowaNiezabudowana`.
* Działki jednej nieruchomości w transakcji (akt, `TRAN_LOKALNY_ID_IIP`, `NIER_CENA_BRUTTO`) → jeden rekord.
* `area_m2` = suma `ST_Area` poligonów różnych działek w EPSG:2180 (nie ufamy `DZI_POW_EWID`: w Krakowie
  w hektarach, w Warszawie w m²; `NIER_POW_GRUNTU` ma ten sam problem).
* Cena: suma `DZI_CENA_BRUTTO` (gdy dla wszystkich działek) → `NIER_CENA_BRUTTO` → `TRAN_CENA_BRUTTO`
  (jedna nieruchomość w akcie).
* `parcel_numbers` = numery działek po przecinku, `zoning` = unikalne wartości `DZI_PRZEZN_WMPZP`
  (rozdzielone `;`), `function` = `DZI_SPOSOB_UZYT` największej działki.
* `geom` = `ST_PointOnSurface` sumy działek → EPSG:4326, `source_key` = `dzialki:<najmniejszy gid>`.

### Wspólne

* `price_per_m2 = price / area_m2`, gdy cena > 0 i powierzchnia ≥ 1 m².
* `price_total` = `TRAN_CENA_BRUTTO`, `transaction_kind` = `TRAN_RODZAJ_TRANS`, `share` = `NIER_UDZIAL`,
  `version_ts` = `TRAN_WERSJA_ID`, `tran_id` = `TRAN_LOKALNY_ID_IIP`.
* `address` – z `*_ADRES` funkcją `formatAddress` (`address.js`): `ul. X 5, Miasto`; cechy `ulica/aleja/aleje/plac/osiedle`
  → `ul./al./pl./os.`; napisy pisane WIELKIMI literami (Kraków) zamieniane na „Tytułowe” (z zachowaniem
  liczebników rzymskich); przy kilku adresach (`|`) wybierany najpełniejszy.
* Rekordy bez daty aktu albo bez geometrii są pomijane (w `transactions` obie kolumny są NOT NULL).

### Wartości odstające (`is_outlier`, `outlier_reason`)

Rekordy nie są usuwane – dostają `is_outlier = true` i listę kodów w `outlier_reason` (po przecinku).
API pomija je w statystykach. Progi są w `OUTLIER_RULES` (`build.js`).

| kod | warunek |
|---|---|
| `brak_ceny` | nie da się ustalić ceny (wszystkie pola cen puste) |
| `pakiet` | kilka nieruchomości w akcie i jedna cena, której nie da się rozdzielić; albo cenę całego aktu wpisano jednej z kilku nieruchomości (suma cen w akcie > cena aktu) |
| `cena_niska` | cena < 1 000 zł (0, 1 zł, …) |
| `data_przyszla` | data aktu po dniu przebudowy |
| `data_stara` | data aktu przed 2000-01-01 |
| `nierynkowa` | `TRAN_RODZAJ_TRANS` inny niż `wolnyRynek`, `sprzedazPrzetargowa` lub pusty (bonifikata, bezprzetargowa, egzekucja, cel publiczny) |
| `udzial` | `NIER_UDZIAL` < 1 (np. `1/2`, `3416/1381253`); `1/1`, `2/2`, puste i śmieci (`/`) – bez oznaczenia |
| `cena_m2_niska` / `cena_m2_wysoka` | cena za m² poza zakresem: lokal 2 000–100 000, budynek 500–50 000, działka 5–50 000 zł/m² |
| `powierzchnia` | lokal < 10 m² lub > 500 m² (np. „garaż” = cała hala garażowa) |

Górny próg dla działek podniesiono z początkowych 20 000 do 50 000 zł/m²: w Warszawie (import 2021–2026)
ok. 50 działek niezabudowanych w Śródmieściu i na Woli (Chłodna, Grzybowska, Krochmalna, Leszno, Al. Jerozolimskie)
sprzedano za 20–45 tys. zł/m² – to spójne, rynkowe ceny gruntów inwestycyjnych (np. jeden akt z kilkunastoma
działkami wycenionymi osobno po ok. 41 tys. zł/m²). Powyżej 50 tys. zł/m² zostaje kilka pojedynczych rekordów.

Brak powierzchni (częsty w budynkach) **nie** jest powodem oznaczenia – taki rekord ma po prostu
`price_per_m2 = NULL` i nie trafia do statystyk ceny za m².

## Znane ograniczenia danych

* Ta sama sprzedaż mieszkania jest w kilku warstwach (lokal + budynek + działki) – nigdy nie sumujemy warstw;
  budynki/działki pobieramy tylko dla nieruchomości zabudowanych/niezabudowanych.
* Ceny pakietowe (dziesiątki lokali za jedną kwotę, mieszkanie + miejsce postojowe bez rozbicia) są oznaczane
  jako `pakiet`, nie dzielimy ich proporcjonalnie.
* Udziały w halach garażowych: `LOK_POW_UZYT` to powierzchnia całej hali, a `NIER_UDZIAL` bywa pusty –
  łapią je reguły `powierzchnia` i `cena_m2_niska`.
* `LOK_FUNKCJA` bywa pusta albo `inna` także dla mieszkań (szczególnie w Krakowie) – API bierze tylko `mieszkalna`.
* Powierzchnia użytkowa budynków (`BUD_POW_UZYT`) jest rzadko podawana → mało transakcji budynków z ceną za m².
* Liczba nieruchomości w akcie jest liczona tylko w obrębie zaimportowanych danych: jeśli część aktu leży poza
  obszarem importu (np. garaż w innej dzielnicy/gminie), lokal może dostać cenę całego aktu.
* Ten sam lokal/budynek sprzedany w jednym akcie kilku nabywcom w częściach o identycznym udziale może zostać
  zredukowany do jednego rekordu (deduplikacja podwójnych rejestracji) – takie rekordy i tak mają `udzial`.
* Po `--fetch-only` i osobnym `--build-only` stare wersje obiektów zostają w `rcn_raw` (usuwa je dopiero przebudowa
  w tym samym uruchomieniu co pobieranie); deduplikacja po akcie i obiekcie usuwa większość takich duplikatów.
* W całym RCN są akty z datą w przyszłości (ok. 100) i sprzed 2000 r. – są oznaczane (przy domyślnym `--from`
  tych drugich w ogóle nie pobieramy).
* Warszawskie dane z lat ok. 2017–2021 w dużej części nie mają geometrii (takie obiekty nie są zwracane
  z filtrem BBOX, więc nie trafiają do bazy). Rok 2021 jest już dobrze pokryty (ok. 39 tys. lokali).
* Dane spływają do RCN z opóźnieniem – ostatnie miesiące są niekompletne.
* Rynek (`TRAN_RODZAJ_RYNKU`) bywa wpisany błędnie (np. „pierwotny” przy sprzedaży przez osobę fizyczną).
* Prostokąty obszarów obejmują także fragmenty sąsiednich gmin.
