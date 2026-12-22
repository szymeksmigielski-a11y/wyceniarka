// GET /api/geocode?q= – adres -> współrzędne (UUG GUGiK, awaryjnie Nominatim).
import { Router } from 'express';
import { badRequest } from '../lib/errors.js';
import { normalizeQuery } from '../lib/geocoder.js';
import { readParam } from '../lib/params.js';

const MIN_LEN = 3;
const MAX_LEN = 200;

export function geocodeRouter({ geocoder }) {
  const router = Router();
  router.get('/geocode', async (req, res) => {
    const q = normalizeQuery(readParam(req.query, 'q') ?? '');
    if (!q) throw badRequest('Podaj adres do wyszukania (parametr q).');
    if (q.length < MIN_LEN) throw badRequest(`Wpisz co najmniej ${MIN_LEN} znaki adresu.`);
    if (q.length > MAX_LEN) throw badRequest(`Adres jest za długi (maks. ${MAX_LEN} znaków).`);

    // mode=suggest: podpowiedzi w trakcie pisania – tylko UUG (Nominatim zabrania autouzupełniania)
    const suggest = readParam(req.query, 'mode') === 'suggest';
    const { results, source } = await geocoder.search(q, { fallback: !suggest });
    res.set('X-Geocoder-Source', source);
    res.json({ results });
  });
  return router;
}
