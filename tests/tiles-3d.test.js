import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Document, NodeIO } from '@gltf-transform/core';
import { createUser } from '../auth.js';
import { createApp } from '../index.js';
import {
    buildTerrainCarveGrid,
    cleanup3DTileset,
    generate3DTileset,
    lngLatAltToEcefTransform,
    syncTilesetMetadata,
    wrapGlbInB3dm
} from '../tiles-3d.js';

const origin = 'http://localhost:5173';
const password = 'Correct horse battery staple!';

async function createSampleGlbBytes({ gridSteps = 2, offsetY = 0 } = {}) {
    const doc = new Document();
    const buf = doc.createBuffer();
    const positions = [];
    const normals = [];
    const indices = [];

    const size = 20;
    const cols = gridSteps + 1;
    for (let r = 0; r < cols; r++) {
        for (let c = 0; c < cols; c++) {
            const x = -size / 2 + (c / gridSteps) * size;
            const z = -size / 2 + (r / gridSteps) * size;
            const y = offsetY + Math.sin((c / gridSteps) * Math.PI) * 5;
            positions.push(x, y, z);
            normals.push(0, 1, 0);
        }
    }
    for (let r = 0; r < gridSteps; r++) {
        for (let c = 0; c < gridSteps; c++) {
            const a = r * cols + c;
            const b = a + 1;
            const d = a + cols;
            const e = d + 1;
            indices.push(a, d, b, b, d, e);
        }
    }

    const prim = doc
        .createPrimitive()
        .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(positions)).setBuffer(buf))
        .setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(new Float32Array(normals)).setBuffer(buf))
        .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint32Array(indices)).setBuffer(buf));

    const mesh = doc.createMesh('rock').addPrimitive(prim);
    const node = doc.createNode('rock').setMesh(mesh);
    const scene = doc.createScene('scene').addChild(node);
    doc.getRoot().setDefaultScene(scene);

    const io = new NodeIO();
    return Buffer.from(await io.writeBinary(doc));
}

function ecefTransformToLngLatAlt(transform) {
    const [x, y, z] = [transform[12], transform[13], transform[14]];
    const a = 6378137.0;
    const b = a * (1 - 1 / 298.257223563);
    const e2 = (a * a - b * b) / (a * a);
    const ep2 = (a * a - b * b) / (b * b);
    const p = Math.hypot(x, y);
    const theta = Math.atan2(z * a, p * b);
    const lat = Math.atan2(z + ep2 * b * Math.sin(theta) ** 3, p - e2 * a * Math.cos(theta) ** 3);
    const N = a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
    return [(Math.atan2(y, x) * 180) / Math.PI, (lat * 180) / Math.PI, p / Math.cos(lat) - N];
}

test('wrapGlbInB3dm produces an 8-byte aligned valid b3dm container', async () => {
    const glb = await createSampleGlbBytes();
    const b3dm = wrapGlbInB3dm(glb);

    assert.equal(b3dm.toString('ascii', 0, 4), 'b3dm');
    assert.equal(b3dm.readUInt32LE(4), 1);
    assert.equal(b3dm.readUInt32LE(8), b3dm.length);
    assert.equal(b3dm.length % 8, 0);

    const ftJsonLen = b3dm.readUInt32LE(12);
    assert.equal((28 + ftJsonLen) % 8, 0);
    assert.deepEqual(JSON.parse(b3dm.toString('utf8', 28, 28 + ftJsonLen).trim()), { BATCH_LENGTH: 0 });

    const glbOffset = 28 + ftJsonLen;
    assert.equal(b3dm.toString('ascii', glbOffset, glbOffset + 4), 'glTF');
    assert.equal(b3dm.readUInt32LE(glbOffset + 8), glb.length);
});

test('lngLatAltToEcefTransform round-trips WGS84 coordinates accurately', () => {
    const lng = 16.035671690584703;
    const lat = 48.00670484137298;
    const alt = 400.7;
    const transform = lngLatAltToEcefTransform(lng, lat, alt);
    assert.equal(transform.length, 16);

    const [outLng, outLat, outAlt] = ecefTransformToLngLatAlt(transform);
    assert.ok(Math.abs(outLng - lng) < 1e-9, `lng mismatch: ${outLng} vs ${lng}`);
    assert.ok(Math.abs(outLat - lat) < 1e-9, `lat mismatch: ${outLat} vs ${lat}`);
    assert.ok(Math.abs(outAlt - alt) < 1e-4, `alt mismatch: ${outAlt} vs ${alt}`);
});

test('buildTerrainCarveGrid encodes 64x64 conform, raise, and seam-alpha channels', () => {
    const pts = [];
    for (let x = -8; x <= 8; x += 0.5) {
        for (let z = -8; z <= 8; z += 0.5) {
            pts.push(x, -2, z);
            pts.push(x, 6, z);
        }
    }
    const grid = buildTerrainCarveGrid(new Float32Array(pts), {
        min: [-8, -2, -8],
        max: [8, 6, 8]
    });

    assert.equal(grid.cols, 64);
    assert.equal(grid.rows, 64);
    assert.equal(grid.minX, -20);
    assert.equal(grid.maxX, 20);
    assert.equal(grid.minZ, -20);
    assert.equal(grid.maxZ, 20);

    const bytes = Buffer.from(grid.data, 'base64');
    assert.equal(bytes.length, 64 * 64 * 3);

    // Center cell (32, 32) is deep inside the rock footprint -> conform (< 128) & opaque edgeAlpha
    const centerIdx = (32 * 64 + 32) * 3;
    assert.ok(bytes[centerIdx + 1] < 128, 'center cell should be in conform mode (< 128)');
    assert.equal(bytes[centerIdx + 2], 255, 'center cell should have full edgeAlpha');

    // Outer halo near rock (e.g. x=11, z=0 -> col ~49, row 32) -> raise (> 128) & edgeAlpha 0
    const haloIdx = (32 * 64 + 49) * 3;
    assert.ok(bytes[haloIdx + 1] > 128, 'halo cell should be in raise mode (> 128)');
    assert.equal(bytes[haloIdx + 2], 0, 'halo cell should have edgeAlpha 0');
});

test('generate3DTileset and syncTilesetMetadata handle generation, coordinate updates, and cleanup', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'felslager-3dtiles-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const cragDir = path.join(dir, 'europe/austria/klapf');
    await mkdir(cragDir, { recursive: true });
    const glbPath = path.join(cragDir, 'klapf.glb');
    await writeFile(glbPath, await createSampleGlbBytes({ gridSteps: 4 }));

    // Without coordinates, generation skips cleanly
    const skipped = await generate3DTileset(glbPath, { dataDir: dir });
    assert.equal(skipped, null);

    // Once topo JSON with coordinates arrives, syncTilesetMetadata generates the full tileset
    const topoPath = path.join(cragDir, 'klapf-topo.json');
    await writeFile(
        topoPath,
        JSON.stringify({
            id: 'klapf',
            name: 'Klapf',
            coordinates: [16.03567, 48.0067, 400.7],
            routes: []
        })
    );
    const created = await syncTilesetMetadata(cragDir, 'klapf', dir);
    assert.equal(created, true);

    const tileset = JSON.parse(await readFile(path.join(cragDir, 'tileset.json'), 'utf8'));
    assert.equal(tileset.extras.cragId, 'klapf');
    assert.equal(tileset.extras.cragPath, 'europe/austria/klapf');
    assert.deepEqual(tileset.extras.coordinates, [16.03567, 48.0067, 400.7]);
    assert.equal(tileset.root.content.uri, 'lod0.b3dm');
    assert.ok(tileset.extras.terrainCarve?.data);

    const lod0 = await readFile(path.join(cragDir, 'lod0.b3dm'));
    assert.equal(lod0.toString('ascii', 0, 4), 'b3dm');

    // Updating coordinates in topo JSON updates tileset.json in place
    await writeFile(
        topoPath,
        JSON.stringify({
            id: 'klapf',
            name: 'Klapf Updated',
            coordinates: [16.04, 48.01, 412.5],
            routes: []
        })
    );
    const updated = await syncTilesetMetadata(cragDir, 'klapf', dir);
    assert.equal(updated, true);

    const updatedTileset = JSON.parse(await readFile(path.join(cragDir, 'tileset.json'), 'utf8'));
    assert.equal(updatedTileset.extras.name, 'Klapf Updated');
    assert.deepEqual(updatedTileset.extras.coordinates, [16.04, 48.01, 412.5]);
    const [outLng, outLat, outAlt] = ecefTransformToLngLatAlt(updatedTileset.root.transform);
    assert.ok(Math.abs(outLng - 16.04) < 1e-6);
    assert.ok(Math.abs(outLat - 48.01) < 1e-6);
    assert.ok(Math.abs(outAlt - 412.5) < 1e-2);

    // Cleanup removes tileset.json and .b3dm files
    await cleanup3DTileset(cragDir);
    const remaining = await readdir(cragDir);
    assert.ok(!remaining.includes('tileset.json'));
    assert.ok(!remaining.includes('lod0.b3dm'));
});

test('PUT .glb automatically generates tileset.json, sets has3DTopo in fels-layer.json, and DELETE cleans up', async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'felslager-3dtiles-http-'));
    const dataDir = path.join(directory, 'content');
    await mkdir(dataDir);

    const server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseURL = `http://127.0.0.1:${server.address().port}`;
    const config = {
        dataDir,
        databasePath: path.join(directory, 'private', 'auth.sqlite'),
        secret: 'test-secret-with-at-least-thirty-two-characters',
        baseURL: `${baseURL}/api/auth`,
        studioURL: origin,
        trustedOrigins: [origin],
        production: false,
        trustProxy: false
    };

    const instance = await createApp(config, {
        optimizeGlb: async () => {}
    });
    server.on('request', (req, res) => instance.app(req, res));
    t.after(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await instance.close();
        await rm(directory, { recursive: true, force: true });
    });

    const email = `user-${crypto.randomUUID()}@example.test`;
    await createUser(config, { email, password, name: 'Editor' });
    const signIn = await fetch(`${baseURL}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
    });
    const cookie = signIn.headers
        .getSetCookie()
        .map((v) => v.split(';')[0])
        .join('; ');

    const put = (route, body, contentType = 'application/json') =>
        fetch(`${baseURL}${route}`, {
            method: 'PUT',
            headers: { Origin: origin, Cookie: cookie, 'Content-Type': contentType },
            body
        });

    const cragJson = {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [16.03567, 48.0067] },
        properties: {
            id: 'klapf',
            name: 'Klapf',
            kind: 'sector',
            type: ['sports-climbing'],
            tags: [],
            description_de: '',
            description_en: '',
            equipment: [],
            assets: { images: [] },
            date: '2026-10-25',
            updated: '2026-12-30'
        }
    };
    const topoJson = {
        id: 'klapf',
        name: 'Klapf',
        date: '2026-10-25',
        updated: '2026-12-30',
        coordinates: [16.03567, 48.0067, 400.7],
        routes: []
    };

    assert.equal((await put('/api/fs/klapf/klapf.json', JSON.stringify(cragJson))).status, 200);
    assert.equal((await put('/api/fs/klapf/klapf-topo.json', JSON.stringify(topoJson))).status, 200);

    const glb = await createSampleGlbBytes({ gridSteps: 4 });
    assert.equal((await put('/api/fs/klapf/klapf.glb', glb, 'model/gltf-binary')).status, 200);

    // fels-layer.json should now advertise has3DTopo: true
    const layerResp = await fetch(`${baseURL}/api/fs/fels-layer.json`);
    assert.equal(layerResp.status, 200);
    const layer = await layerResp.json();
    const klapfFeature = layer.features.find((f) => f.properties.id === 'klapf');
    assert.equal(klapfFeature?.properties?.has3DTopo, true);

    // tileset.json and lod0.b3dm should be served with no-cache
    const tilesetResp = await fetch(`${baseURL}/api/fs/klapf/tileset.json`);
    assert.equal(tilesetResp.status, 200);
    assert.equal(tilesetResp.headers.get('cache-control'), 'public, no-cache');
    const tileset = await tilesetResp.json();
    assert.equal(tileset.root.content.uri, 'lod0.b3dm');

    const lod0Resp = await fetch(`${baseURL}/api/fs/klapf/lod0.b3dm`);
    assert.equal(lod0Resp.status, 200);
    assert.equal(lod0Resp.headers.get('cache-control'), 'public, no-cache');

    // Deleting klapf.glb should remove tileset.json and clear has3DTopo
    const delResp = await fetch(`${baseURL}/api/fs/klapf/klapf.glb`, {
        method: 'DELETE',
        headers: { Origin: origin, Cookie: cookie }
    });
    assert.equal(delResp.status, 200);
    assert.equal((await fetch(`${baseURL}/api/fs/klapf/tileset.json`)).status, 404);

    const layerAfter = await (await fetch(`${baseURL}/api/fs/fels-layer.json`)).json();
    const klapfAfter = layerAfter.features.find((f) => f.properties.id === 'klapf');
    assert.equal(klapfAfter?.properties?.has3DTopo, undefined);
});
