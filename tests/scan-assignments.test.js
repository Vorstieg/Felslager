import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createUser } from '../auth.js';
import { createApp } from '../index.js';

const origin = 'http://localhost:5173';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'felslager-scans-'));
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
  let service = createApp(config);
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
  const alice = await createUser(config, { email: 'alice@example.test', name: 'Alice', password });
  const bob = await createUser(config, { email: 'bob@example.test', name: 'Bob', password });

  const login = await request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'alice@example.test', password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');

  return { request, cookie, alice, bob };
}

test('scan assignments and users endpoints require authentication and support full CRUD + filters', async (t) => {
  const f = await fixture(t);

  // Unauthenticated access is rejected
  assert.equal((await f.request('/api/scan-assignments')).status, 401);
  assert.equal((await f.request('/api/users')).status, 401);
  assert.equal(
    (
      await f.request('/api/scan-assignments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Unauth' })
      })
    ).status,
    401
  );

  // CORS preflight allows PATCH
  const preflight = await f.request('/api/scan-assignments/test', {
    method: 'OPTIONS',
    headers: { 'Access-Control-Request-Method': 'PATCH' }
  });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-methods') || '', /PATCH/);

  // GET /api/users returns assignable users sorted by name
  const usersRes = await f.request('/api/users', { headers: { Cookie: f.cookie } });
  assert.equal(usersRes.status, 200);
  const users = await usersRes.json();
  assert.deepEqual(
    users.map((u) => ({ id: u.id, name: u.name, email: u.email })),
    [
      { id: f.alice.id, name: 'Alice', email: 'alice@example.test' },
      { id: f.bob.id, name: 'Bob', email: 'bob@example.test' }
    ]
  );

  // POST /api/scan-assignments creates hydrated assignment
  const createdRes = await f.request('/api/scan-assignments', {
    method: 'POST',
    headers: { Cookie: f.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Hohe Wand – Sektor Nord',
      entryPath: 'at/no/hohe-wand/sektor-nord',
      coordinates: [16.0512, 47.8314],
      assigneeId: f.bob.id,
      notes: 'Morning shade, drone friendly'
    })
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  assert.equal(created.title, 'Hohe Wand – Sektor Nord');
  assert.equal(created.status, 'assigned');
  assert.deepEqual(created.coordinates, [16.0512, 47.8314]);
  assert.equal(created.assignee?.email, 'bob@example.test');
  assert.equal(created.assignedBy?.email, 'alice@example.test');

  // Create a second unassigned item
  const secondRes = await f.request('/api/scan-assignments', {
    method: 'POST',
    headers: { Cookie: f.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Roter Ofen', status: 'in_progress' })
  });
  assert.equal(secondRes.status, 201);
  const second = await secondRes.json();
  assert.equal(second.assigneeId, null);

  // Filter by assigneeId and status
  const byBob = await (
    await f.request(`/api/scan-assignments?assigneeId=${encodeURIComponent(f.bob.id)}`, {
      headers: { Cookie: f.cookie }
    })
  ).json();
  assert.equal(byBob.length, 1);
  assert.equal(byBob[0].id, created.id);

  const inProgress = await (
    await f.request('/api/scan-assignments?status=in_progress', {
      headers: { Cookie: f.cookie }
    })
  ).json();
  assert.equal(inProgress.length, 1);
  assert.equal(inProgress[0].id, second.id);

  // PATCH updates status, unassigns user, and updates notes
  const patchedRes = await f.request(`/api/scan-assignments/${created.id}`, {
    method: 'PATCH',
    headers: { Cookie: f.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'done', assigneeId: null, notes: 'Uploaded to captures' })
  });
  assert.equal(patchedRes.status, 200);
  const patched = await patchedRes.json();
  assert.equal(patched.status, 'done');
  assert.equal(patched.assigneeId, null);
  assert.equal(patched.assignee, null);
  assert.equal(patched.notes, 'Uploaded to captures');

  // DELETE removes assignment
  const delRes = await f.request(`/api/scan-assignments/${created.id}`, {
    method: 'DELETE',
    headers: { Cookie: f.cookie }
  });
  assert.equal(delRes.status, 204);
  assert.equal(
    (
      await f.request(`/api/scan-assignments/${created.id}`, {
        method: 'DELETE',
        headers: { Cookie: f.cookie }
      })
    ).status,
    404
  );
});
