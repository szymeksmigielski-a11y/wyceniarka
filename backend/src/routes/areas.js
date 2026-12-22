// POST /api/areas – sprawdza, czy dane obszaru są w bazie, i w razie potrzeby uruchamia ich pobranie z WFS.
// GET /api/areas/jobs/:id – postęp pobierania.
import express, { Router } from 'express';
import { badRequest, notFound } from '../lib/errors.js';
import { checkAreaSize, checkBbox, checkInPoland } from '../lib/area.js';

export const MAX_RADIUS = 5000;

/** Treść żądania: { bbox: [minLon, minLat, maxLon, maxLat] } albo { lat, lon, radius }. */
export function parseShape(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Podaj obszar w treści żądania (JSON): bbox albo lat, lon i radius.');
  }
  if (body.bbox !== undefined) {
    const bbox = checkAreaSize(checkBbox(body.bbox));
    checkInPoland(bbox);
    return { bbox };
  }
  const { lat, lon, radius } = body;
  if (![lat, lon, radius].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw badRequest('Podaj bbox albo liczby: lat, lon i radius (promień w metrach).');
  }
  if (radius < 100 || radius > MAX_RADIUS) throw badRequest(`Promień musi mieścić się w zakresie 100–${MAX_RADIUS} m.`);
  checkInPoland([lon, lat, lon, lat]);
  return { lat, lon, radius };
}

export function areasRouter({ areas }) {
  const router = Router();

  router.post('/areas', express.json({ limit: '4kb' }), async (req, res) => {
    const result = await areas.ensure(parseShape(req.body));
    res.status(result.status === 'fetching' ? 202 : 200).json(result);
  });

  router.get('/areas/jobs/:id', (req, res) => {
    const job = areas.getJob(req.params.id);
    if (!job) throw notFound('Nie ma takiego zadania – poproś o obszar ponownie.');
    res.set('Cache-Control', 'no-store');
    res.json(job);
  });

  return router;
}
