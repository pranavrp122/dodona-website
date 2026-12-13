import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
// the bundle is built into a fresh temp directory, so a synced repo folder (OneDrive) never races the copy or the clean
let buildRoot;
let outputRoot;
let functionRoot;

before(async () => {
  buildRoot = await mkdtemp(join(tmpdir(), 'dodona-vercel-'));
  outputRoot = join(buildRoot, 'output');
  functionRoot = join(outputRoot, 'functions', 'index.func');
  execFileSync(process.execPath, ['scripts/build-vercel.mjs', '--out', outputRoot], { cwd: repoRoot, stdio: 'inherit' });
});

after(async () => {
  if (buildRoot) await rm(buildRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('the build refuses an output directory outside the system temp folder', () => {
  assert.throws(() => execFileSync(process.execPath, ['scripts/build-vercel.mjs', '--out', join(repoRoot, 'lib')], { cwd: repoRoot, stdio: 'pipe' }), /Refusing to clean/);
});

test('Vercel bundle serves the app and excludes local state', async () => {
  const config = JSON.parse(await readFile(join(outputRoot, 'config.json'), 'utf8'));
  const functionConfig = JSON.parse(await readFile(join(functionRoot, '.vc-config.json'), 'utf8'));
  assert.deepEqual(config, { version: 3, routes: [{ src: '/(.*)', dest: '/index' }] });
  assert.equal(functionConfig.runtime, 'nodejs24.x');
  assert.equal(functionConfig.handler, 'handler.mjs');
  assert.equal(functionConfig.launcherType, 'Nodejs');
  assert.equal(functionConfig.shouldAddHelpers, false);
  await assert.rejects(stat(join(functionRoot, 'app', '.env')));
  await assert.rejects(stat(join(functionRoot, 'app', 'data', 'demo.sqlite')));
  await assert.rejects(stat(join(functionRoot, 'app', 'data', 'audit.jsonl')));

  process.env.APP_ORIGIN = 'https://example.test';
  process.env.WAITLIST_FORM_SECRET = 'v'.repeat(32);
  process.env.AUDIT_LOG_FILE = 'off';
  process.env.DEMO_PLATFORM = '0';
  const { default: handler } = await import(pathToFileURL(join(functionRoot, 'handler.mjs')).href);
  const server = createServer((request, response) => handler(request, response));
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const request = (path, headers = {}) => fetch(`http://127.0.0.1:${address.port}${path}`, { headers });
  try {
    const home = await request('/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Dodona/);
    assert.equal((await request('/styles.css')).status, 200);
    assert.equal((await request('/assets/fonts/open-sans-latin-wght-normal.woff2')).status, 200);
    const video = await request('/assets/media/dashboard-preview.mp4', { Range: 'bytes=0-15' });
    assert.equal(video.status, 206);
    assert.equal((await request('/openapi.json')).status, 200);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});

test('a demo bundle starts with only DEMO_PLATFORM=1 and no secrets', async () => {
  await stat(join(functionRoot, 'app', 'lib', 'vercel-env.mjs'));
  for (const name of ['APP_ORIGIN', 'WAITLIST_FORM_SECRET', 'DEMO_SEED_PASSWORD', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL_ENV', 'VERCEL_URL']) delete process.env[name];
  Object.assign(process.env, { DEMO_PLATFORM: '1', VERCEL_PROJECT_PRODUCTION_URL: 'dodona-demo.example', AUDIT_LOG_FILE: 'off', DEMO_DB_FILE: ':memory:' });
  const { default: handler } = await import(pathToFileURL(join(functionRoot, 'handler.mjs')).href + '?demo');
  const server = createServer((request, response) => handler(request, response));
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const page = await fetch(`http://127.0.0.1:${server.address().port}/sign-in`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /aria-label="Open Sample Labs"/);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});
