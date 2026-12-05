/** Vercel runtime settings the handler passes to createApp: the site origin and the form secret. */
import { randomBytes } from 'node:crypto';

/** APP_ORIGIN, else the preview deployment's URL, else the project's production domain (Vercel sets it without a scheme), else ''. */
export function runtimeOrigin(environment = process.env) {
  if (environment.APP_ORIGIN) return environment.APP_ORIGIN;
  if (environment.VERCEL_ENV === 'preview' && environment.VERCEL_URL) return `https://${environment.VERCEL_URL}`;
  if (environment.VERCEL_PROJECT_PRODUCTION_URL) return `https://${environment.VERCEL_PROJECT_PRODUCTION_URL}`;
  return '';
}

/** WAITLIST_FORM_SECRET, else a random secret for this instance when storage is not configured, else '' (the server refuses to start). */
export function formSecret(environment = process.env) {
  if (environment.WAITLIST_FORM_SECRET) return environment.WAITLIST_FORM_SECRET;
  // Without storage the public forms cannot save anything, so a per-instance secret is enough.
  if (!environment.SUPABASE_URL || !environment.SUPABASE_SERVICE_ROLE_KEY) return randomBytes(32).toString('hex');
  return '';
}
