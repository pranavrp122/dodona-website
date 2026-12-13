import { cp, copyFile, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
// Vercel reads .vercel/output in the repo. Tests may build elsewhere with --out <dir> or VERCEL_BUILD_OUTPUT, but only
// into a directory inside the system temp folder, because the build first removes the whole output directory.
const defaultOutputRoot = resolve(repoRoot, '.vercel', 'output');
const outFlag = process.argv.indexOf('--out');
const requested = outFlag !== -1 ? process.argv[outFlag + 1] : process.env.VERCEL_BUILD_OUTPUT;
const outputRoot = requested ? resolve(requested) : defaultOutputRoot;

async function checkOutputRoot(path) {
  if (path === defaultOutputRoot) return;
  const temp = await realpath(tmpdir());
  const parent = await realpath(resolve(path, '..')).catch(() => null);
  const inside = parent && relative(temp, parent);
  if (inside === null || inside === undefined || inside.startsWith('..') || isAbsolute(inside)) {
    throw new Error('Refusing to clean an unexpected Vercel output path. Use the default, or a directory inside the system temp folder.');
  }
}
await checkOutputRoot(outputRoot);

const functionRoot = join(outputRoot, 'functions', 'index.func');
const appRoot = join(functionRoot, 'app');

async function copyTreeByExtension(sourceRoot, destinationRoot, allowedExtensions) {
  await mkdir(destinationRoot, { recursive: true });
  const entries = await readdir(sourceRoot, { withFileTypes: true });
  for (const entry of entries) {
    const source = join(sourceRoot, entry.name);
    const destination = join(destinationRoot, entry.name);
    if (entry.isDirectory()) {
      await mkdir(destination, { recursive: true });
      await copyTreeByExtension(source, destination, allowedExtensions);
    } else if (allowedExtensions.has(extname(entry.name).toLowerCase())) {
      await copyFile(source, destination);
    }
  }
}

async function copyRootSources() {
  const entries = await readdir(repoRoot, { withFileTypes: true });
  const rootPattern = /\.(?:html|css|js|mjs)$/i;
  for (const entry of entries) {
    if (entry.isFile() && (rootPattern.test(entry.name) || entry.name === 'site.json' || entry.name === 'package.json')) {
      await copyFile(join(repoRoot, entry.name), join(appRoot, entry.name));
    }
  }
}

// a synced folder can hold a file for a moment while it is being removed, so the removal retries
await rm(outputRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
await mkdir(appRoot, { recursive: true });
await copyRootSources();
await cp(join(repoRoot, 'assets'), join(appRoot, 'assets'), { recursive: true });
await copyTreeByExtension(join(repoRoot, 'lib'), join(appRoot, 'lib'), new Set(['.mjs']));
await copyTreeByExtension(join(repoRoot, 'data'), join(appRoot, 'data'), new Set(['.json']));
await copyTreeByExtension(join(repoRoot, 'widget'), join(appRoot, 'widget'), new Set(['.js', '.css']));
await cp(join(repoRoot, 'node_modules'), join(appRoot, 'node_modules'), { recursive: true });
await copyFile(join(repoRoot, 'vercel', 'handler.mjs'), join(functionRoot, 'handler.mjs'));

const config = { version: 3, routes: [{ src: '/(.*)', dest: '/index' }] };
const functionConfig = { runtime: 'nodejs24.x', handler: 'handler.mjs', launcherType: 'Nodejs', shouldAddHelpers: false };
await writeFile(join(outputRoot, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
await writeFile(join(functionRoot, '.vc-config.json'), `${JSON.stringify(functionConfig, null, 2)}\n`);
console.log(`Built ${outputRoot === defaultOutputRoot ? join('.vercel', 'output') : outputRoot}`);
