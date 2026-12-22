// Aplikacja Express (bez nasłuchiwania – to robi server.js; testy startują ją na porcie 0).
import express from 'express';
import { createAreaService } from './lib/area-service.js';
import { HttpError, isDbUnavailable, notFound } from './lib/errors.js';
import { createGeocoder } from './lib/geocoder.js';
import { requestLogger } from './lib/request-log.js';
import { areasRouter } from './routes/areas.js';
import { coverageRouter } from './routes/coverage.js';
import { geocodeRouter } from './routes/geocode.js';
import { healthRouter } from './routes/health.js';
import { transactionsRouter } from './routes/transactions.js';
import { valuationRouter } from './routes/valuation.js';

/**
 * @param {object} [opts]
 * @param {object} [opts.geocoder]    gotowy geokoder (domyślnie createGeocoder)
 * @param {typeof fetch} [opts.fetch] fetch dla domyślnego geokodera (testy: atrapa)
 * @param {object} [opts.areas]       usługa danych na żądanie (domyślnie createAreaService)
 * @param {boolean} [opts.logRequests]
 * @param {{ error: Function }} [opts.logger]
 */
export function createApp(opts = {}) {
  const {
    fetch: fetchImpl,
    geocoder = createGeocoder(fetchImpl ? { fetch: fetchImpl } : {}),
    logRequests = process.env.LOG_REQUESTS !== '0',
    logger = console,
    areas = createAreaService({ logger }),
  } = opts;

  const app = express();
  app.disable('x-powered-by');

  if (logRequests) app.use(requestLogger());

  const api = express.Router();
  api.use(healthRouter());
  api.use(geocodeRouter({ geocoder }));
  api.use(valuationRouter());
  api.use(transactionsRouter());
  api.use(coverageRouter());
  api.use(areasRouter({ areas }));
  app.use('/api', api);

  // nieznane ścieżki (także poza /api) -> JSON 404
  app.use((req, res, next) => next(notFound()));

  // centralna obsługa błędów – bez stack trace'ów dla klienta
  app.use((err, req, res, next) => {
    let status = Number(err?.status ?? err?.statusCode) || 500;
    if (status < 400 || status > 599) status = 500;
    let message;
    if (err instanceof HttpError) {
      message = err.message;
    } else if (isDbUnavailable(err)) {
      status = 503;
      message = 'Baza danych jest chwilowo niedostępna. Spróbuj ponownie za chwilę.';
    } else if (status < 500) {
      message = 'Nieprawidłowe żądanie.'; // np. błędy zgłoszone przez samo Express
    } else {
      message = 'Wystąpił błąd serwera. Spróbuj ponownie za chwilę.';
    }
    if (status >= 500) logger.error(`[${req.method} ${req.originalUrl}] ${err?.stack ?? err}`);
    if (res.headersSent) return next(err); // Express przerwie połączenie
    res.status(status).json({ error: message });
  });

  return app;
}

