// Błędy HTTP z komunikatem przeznaczonym dla użytkownika (po polsku).

export class HttpError extends Error {
  constructor(status, message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'HttpError';
    this.status = status;
    this.expose = true; // komunikat można pokazać klientowi
  }
}

export const badRequest = (message) => new HttpError(400, message);
export const notFound = (message = 'Nie ma takiego zasobu API.') => new HttpError(404, message);

// Kody błędów oznaczające, że baza jest niedostępna (a nie że zapytanie jest złe).
const DB_UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN',
  '57P01', '57P02', '57P03', // admin_shutdown, crash_shutdown, cannot_connect_now
  '53300', // too_many_connections
]);

export function isDbUnavailable(err) {
  if (!err) return false;
  if (DB_UNAVAILABLE_CODES.has(err.code)) return true;
  if (err.errors && Array.isArray(err.errors)) return err.errors.some(isDbUnavailable); // AggregateError
  return /Connection terminated|connect ECONNREFUSED|timeout exceeded when trying to connect/i.test(err.message || '');
}
