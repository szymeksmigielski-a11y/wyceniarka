// GET /api/transactions – transakcje w prostokącie mapy (GeoJSON FeatureCollection).
import { Router } from 'express';
import { query } from '../db.js';
import { badRequest } from '../lib/errors.js';
import { parseBbox as parseBboxText } from '../lib/area.js';
import { transactionDto } from '../lib/format.js';
import { readNumber, readParam, readPropertyType, readYears } from '../lib/params.js';

export const MAX_BBOX_DEG = 0.2;
const BBOX_EPS = 1e-4; // „maks. ok. 0.2°” – drobny zapas na zaokrąglenia po stronie mapy

export function parseBbox(raw) {
  if (raw === undefined) {
    throw badRequest('Brak wymaganego parametru bbox (minLon,minLat,maxLon,maxLat).');
  }
  const [minLon, minLat, maxLon, maxLat] = parseBboxText(raw);
  if (maxLon - minLon > MAX_BBOX_DEG + BBOX_EPS || maxLat - minLat > MAX_BBOX_DEG + BBOX_EPS) {
    throw badRequest('Obszar jest za duży – maksymalnie ok. 0,2° × 0,2°. Przybliż mapę.');
  }
  return [minLon, minLat, maxLon, maxLat];
}

export function transactionsRouter() {
  const router = Router();
  router.get('/transactions', async (req, res) => {
    const bbox = parseBbox(readParam(req.query, 'bbox'));
    const type = readPropertyType(req.query, { required: false });
    const years = readYears(req.query);
    const limit = readNumber(req.query, 'limit', { def: 1000, min: 1, max: 5000, integer: true, label: 'maks. liczba transakcji' });

    // te same reguły co w wycenie: bez odstających, z ceną za m², lokale tylko mieszkalne
    const values = [...bbox, years, limit];
    const where = [
      't.geom && ST_MakeEnvelope($1, $2, $3, $4, 4326)',
      't.transaction_date >= (current_date - make_interval(years => $5::int))::date',
      't.is_outlier = false',
      't.price_per_m2 > 0',
      "(t.property_type <> 'lokal' OR t.function = 'mieszkalna')",
    ];
    if (type) {
      values.push(type);
      where.push(`t.property_type = $${values.length}`);
    }
    const { rows } = await query(
      `SELECT t.id, t.property_type, t.transaction_date, t.price, t.area_m2, t.price_per_m2, t.market,
              t.rooms, t.floor, t.address, ST_Y(t.geom) AS lat, ST_X(t.geom) AS lon
       FROM transactions t
       WHERE ${where.join(' AND ')}
       ORDER BY t.transaction_date DESC, t.id DESC
       LIMIT $6`,
      values,
    );

    res.json({
      type: 'FeatureCollection',
      features: rows.map((r) => {
        const properties = { ...transactionDto(r, { withDistance: false }), type: r.property_type };
        return {
          type: 'Feature',
          id: properties.id,
          geometry: { type: 'Point', coordinates: [properties.lon, properties.lat] },
          properties,
        };
      }),
    });
  });
  return router;
}
