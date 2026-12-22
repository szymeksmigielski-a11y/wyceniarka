// GET /api/valuation – wycena na podstawie transakcji z okolicy.
import { Router } from 'express';
import { query } from '../db.js';
import { checkAreaSize, parseBbox } from '../lib/area.js';
import { badRequest } from '../lib/errors.js';
import { MARKETS, readEnum, readLatLon, readNumber, readParam, readPropertyType, readYears } from '../lib/params.js';
import { buildValuationQuery, mapValuationResult } from '../lib/valuation.js';

export function parseValuationParams(qs) {
  // miejsce: prostokąt (bbox) albo punkt z promieniem
  const rawBbox = readParam(qs, 'bbox');
  if (rawBbox !== undefined && ['lat', 'lon', 'radius'].some((k) => readParam(qs, k) !== undefined)) {
    throw badRequest('Podaj albo bbox, albo punkt (lat, lon, radius) – nie oba naraz.');
  }
  const bbox = rawBbox === undefined ? null : checkAreaSize(parseBbox(rawBbox));
  const { lat, lon } = bbox ? { lat: null, lon: null } : readLatLon(qs);
  const type = readPropertyType(qs, { required: true });
  const radius = bbox ? null : readNumber(qs, 'radius', { def: 1000, min: 100, max: 5000, label: 'promień w metrach' });
  const years = readYears(qs);
  const area = readNumber(qs, 'area', {
    def: null, min: 0, minExclusive: true, max: 1_000_000, label: 'powierzchnia w m²',
  });
  let market = readEnum(qs, 'market', MARKETS, {
    invalidMessage: 'Nieprawidłowy rynek (parametr market) – dozwolone: pierwotny, wtorny.',
  });
  // rynek ma znaczenie tylko dla lokali (kontrakt) – dla innych typów ignorujemy
  if (type !== 'lokal') market = null;
  return { lat, lon, bbox, type, radius, years, area, market };
}

export function valuationRouter() {
  const router = Router();
  router.get('/valuation', async (req, res) => {
    const params = parseValuationParams(req.query);
    const { text, values } = buildValuationQuery(params);
    const { rows } = await query(text, values);
    res.json(mapValuationResult(rows[0], params));
  });
  return router;
}
