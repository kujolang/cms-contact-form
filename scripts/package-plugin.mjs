import { execFileSync } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, rename, rm, utimes } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const archive = join(dist, 'cms-contact-form.zip');
const entries = [
  '.env.example',
  'Dockerfile',
  'LICENSE',
  'README.md',
  'SECURITY.md',
  'examples/contact.html',
  'kujo-plugin.json',
  'package.json',
  'scripts/check-brand-isolation.sh',
  'scripts/package-plugin.mjs',
  'src/cli.mjs',
  'src/contact-form.js',
  'src/server.mjs',
  'test/cli.test.mjs',
  'test/contact-form.test.mjs',
  'test/server.test.mjs',
];
const timestamp = new Date('1980-01-01T00:00:00Z');
await mkdir(dist, { recursive: true });
const staging = await mkdtemp(join(dist, '.package-'));
try {
  for (const entry of entries) {
    const source = join(root, entry);
    if (!(await lstat(source)).isFile()) throw new Error(`Package entry must be a regular file: ${entry}`);
    const target = join(staging, entry);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
    await chmod(target, 0o644);
    await utimes(target, timestamp, timestamp);
  }
  const candidate = join(staging, 'cms-contact-form.zip');
  execFileSync('zip', ['-q', '-X', candidate, ...entries], {
    cwd: staging, stdio: 'inherit', env: { PATH: process.env.PATH, TZ: 'UTC' },
  });
  await rename(candidate, archive);
} finally {
  await rm(staging, { recursive: true, force: true });
}
process.stdout.write(`${archive}\n`);
