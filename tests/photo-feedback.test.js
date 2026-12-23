import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createUser } from '../auth.js';
import { createApp } from '../index.js';

const origin = 'http://localhost:5173';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'felslager-feedback-'));
  const dataDir = path.join(directory, 'content');
  await mkdir(dataDir);
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const config = {
    dataDir,
    databasePath: path.join(directory, 'private', 'auth.sqlite'),
    secret: 'test-secret-with-at-least-thirty-two-characters',
    baseURL: `${url}/api/auth`,
    studioURL: origin,
    trustedOrigins: [origin],
    production: false,
    trustProxy: false
  };
  const service = createApp(config);
  server.on('request', (req, res) => service.app(req, res));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    service.close();
    await rm(directory, { recursive: true, force: true });
  });

  const request = (route, init = {}) =>
    fetch(url + route, { ...init, headers: { Origin: origin, ...init.headers } });

  const password = 'Correct horse battery staple!';
  await createUser(config, { email: 'editor@example.test', name: 'Editor', password });
  const login = await request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'editor@example.test', password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');

  return { request, cookie, directory };
}

async function samplePng() {
  return sharp({
    create: { width: 120, height: 80, channels: 3, background: { r: 180, g: 170, b: 160 } }
  })
    .png()
    .toBuffer();
}

function validMetadata() {
  return {
    version: 1,
    license: 'CC0-1.0',
    imageWidth: 120,
    imageHeight: 80,
    sourceKind: 'photo',
    detectionOptions: { confidence: 0.3, iou: 0.5, multiScale: false },
    items: [
      {
        outcome: 'corrected',
        originalClass: 'bolt',
        finalClass: 'belay',
        confidence: 0.62,
        originalBbox: [10, 10, 30, 30],
        finalBbox: [14, 12, 34, 32],
        moved: true,
        reclassified: true
      },
      {
        outcome: 'rejected',
        originalClass: 'bolt',
        finalClass: null,
        confidence: 0.34,
        originalBbox: [60, 40, 80, 60],
        finalBbox: null,
        moved: false,
        reclassified: false
      }
    ]
  };
}

test('POST /api/processing/photos/feedback validates CC0 payload, deduplicates images, and strips metadata', async (t) => {
  const f = await fixture(t);
  const png = await samplePng();

  const makeForm = (meta = validMetadata()) => {
    const form = new FormData();
    form.append('metadata', JSON.stringify(meta));
    form.append('image', new Blob([png], { type: 'image/png' }), 'wall.png');
    return form;
  };

  // Unauthenticated request is rejected
  const unauth = await f.request('/api/processing/photos/feedback', {
    method: 'POST',
    body: makeForm()
  });
  assert.equal(unauth.status, 401);

  // Non-CC0 license is rejected
  const badLicense = await f.request('/api/processing/photos/feedback', {
    method: 'POST',
    headers: { Cookie: f.cookie },
    body: makeForm({ ...validMetadata(), license: 'CC-BY-4.0' })
  });
  assert.equal(badLicense.status, 400);

  // Valid submission stores image + event JSON
  const res1 = await f.request('/api/processing/photos/feedback', {
    method: 'POST',
    headers: { Cookie: f.cookie },
    body: makeForm()
  });
  assert.equal(res1.status, 201);
  const body1 = await res1.json();
  assert.equal(body1.count, 2);
  assert.match(body1.imageSha256, /^[a-f0-9]{64}$/);

  // Second submission for same photo deduplicates image and appends second event
  const res2 = await f.request('/api/processing/photos/feedback', {
    method: 'POST',
    headers: { Cookie: f.cookie },
    body: makeForm({ ...validMetadata(), sourceKind: 'gap' })
  });
  assert.equal(res2.status, 201);
  const body2 = await res2.json();
  assert.equal(body2.imageSha256, body1.imageSha256);
  assert.notEqual(body2.id, body1.id);

  const images = await readdir(path.join(f.directory, 'private', 'feedback', '2d', 'images'));
  assert.deepEqual(images, [`${body1.imageSha256}.png`]);

  const events = await readdir(
    path.join(f.directory, 'private', 'feedback', '2d', 'events', body1.imageSha256)
  );
  assert.equal(events.length, 2);

  const savedEvent = JSON.parse(
    await readFile(
      path.join(f.directory, 'private', 'feedback', '2d', 'events', body1.imageSha256, `${body1.id}.json`),
      'utf8'
    )
  );
  assert.equal(savedEvent.license, 'CC0-1.0');
  assert.equal(savedEvent.items.length, 2);
});
