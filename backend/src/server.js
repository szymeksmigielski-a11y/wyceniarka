// Punkt wejścia API: nasłuch na PORT (domyślnie 3000) + łagodne zamykanie.
import { createApp } from './app.js';
import { closePool } from './db.js';
import { createAreaService } from './lib/area-service.js';
import { ensureSchema } from './schema.js';

const PORT = Number(process.env.PORT) || 3000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

const areas = createAreaService();
try {
  await ensureSchema();
  await areas.recover();
} catch (err) {
  // Docker uruchomi kontener ponownie (restart: unless-stopped)
  console.error(`Nie udało się przygotować bazy: ${err.message}`);
  process.exit(1);
}

const server = createApp({ areas }).listen(PORT, () => {
  console.log(`Wyceniarka API nasłuchuje na porcie ${PORT}`);
});
server.on('error', (err) => {
  console.error(`Nie udało się uruchomić serwera: ${err.message}`);
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: zamykanie serwera…`);
  const force = setTimeout(() => {
    console.error('Przekroczono czas zamykania – wymuszam zakończenie.');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref();
  try {
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    });
    await closePool();
    console.log('Zamknięto serwer i pulę połączeń z bazą.');
    process.exit(0);
  } catch (err) {
    console.error(`Błąd podczas zamykania: ${err.message}`);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error('Nieobsłużone odrzucenie obietnicy:', err);
});
