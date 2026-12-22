// GET /api/health – stan API i połączenia z bazą.
import { Router } from 'express';
import { query } from '../db.js';

const DB_CHECK_TIMEOUT_MS = 3000;

async function dbAlive() {
  let timer;
  try {
    await Promise.race([
      query('SELECT 1'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), DB_CHECK_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function healthRouter() {
  const router = Router();
  router.get('/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (await dbAlive()) {
      res.json({ status: 'ok', db: true });
    } else {
      res.status(503).json({ status: 'error', db: false, error: 'Brak połączenia z bazą danych.' });
    }
  });
  return router;
}
