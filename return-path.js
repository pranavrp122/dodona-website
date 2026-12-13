/** Where sign-in may send someone back to: only this site's booking page for one quote, never another site or path. */
const BOOK_RETURN = /^\/book\?quote=[A-Za-z0-9_-]{1,64}$/;

/** The `next` path from a query string when it is on the allowed list, otherwise null. */
export function returnPath(search) {
  const next = new URLSearchParams(search || '').get('next');
  return next && BOOK_RETURN.test(next) ? next : null;
}
