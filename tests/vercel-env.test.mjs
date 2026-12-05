import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeOrigin, formSecret } from '../lib/vercel-env.mjs';

const STORAGE = { SUPABASE_URL: 'https://test-project.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-only-service-role-key' };

test('the origin is APP_ORIGIN, else the preview URL, else the production domain, else empty', () => {
  const vercel = { VERCEL_ENV: 'preview', VERCEL_URL: 'dodona-git-x.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'dodona-demo.vercel.app' };
  assert.equal(runtimeOrigin({ ...vercel, APP_ORIGIN: 'https://dodona.markets' }), 'https://dodona.markets');
  assert.equal(runtimeOrigin(vercel), 'https://dodona-git-x.vercel.app');
  assert.equal(runtimeOrigin({ ...vercel, VERCEL_ENV: 'production' }), 'https://dodona-demo.vercel.app');
  assert.equal(runtimeOrigin({ VERCEL_ENV: 'production', VERCEL_URL: 'dodona-abc.vercel.app' }), '');
  assert.equal(runtimeOrigin({}), '');
});

test('a per-instance form secret is made only when storage is not configured', () => {
  assert.equal(formSecret({ WAITLIST_FORM_SECRET: 's'.repeat(32) }), 's'.repeat(32));
  assert.equal(formSecret({ ...STORAGE, WAITLIST_FORM_SECRET: 's'.repeat(32) }), 's'.repeat(32));
  const made = formSecret({});
  assert.match(made, /^[a-f0-9]{64}$/);
  assert.notEqual(formSecret({}), made, 'fresh for each instance');
  assert.match(formSecret({ SUPABASE_URL: STORAGE.SUPABASE_URL }), /^[a-f0-9]{64}$/, 'half a storage config is no storage, as the server sees it');
  assert.equal(formSecret(STORAGE), '', 'with storage and no secret the server still refuses to start');
});
