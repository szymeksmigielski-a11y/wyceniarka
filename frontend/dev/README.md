# Mock API (dev)

Uruchom z katalogu głównego repo: `node frontend/dev/mock-api.mjs` i otwórz http://localhost:5173 – serwer (bez zależności) serwuje `frontend/public` i odpowiada fałszywymi danymi na `/api/*` w kształcie z `docs/API.md`.
Zmienne: `PORT` (domyślnie 5173), `MOCK_DELAY` (opóźnienie API w ms, domyślnie 400), `MOCK_EMPTY=1` (udaje pustą bazę).
Przypadki testowe: pierwsze zapytanie o dane miejsce → 5 s udawanego pobierania z paskiem postępu; punkt poza Warszawą → 0 transakcji; działka w promieniu 1 km → mało transakcji; adres zawierający „brak” → brak wyników geokodowania, „blad” → błąd 500.
