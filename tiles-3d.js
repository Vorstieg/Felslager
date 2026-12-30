import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTTextureWebP } from '@gltf-transform/extensions';
import { cloneDocument, prune, simplify, textureCompress, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = 2 * WGS84_F - WGS84_F * WGS84_F;

const CARVE_GRID_SIZE = 64;
const CARVE_PAD_METERS = 12;
const CARVE_FLOOR_DROP = 0.8;
const LOD0_TARGET_TRIANGLES = 35000;
const TILE_MAX_TRIANGLES = 150000;
const LOD0_MAX_TEXTURE_SIZE = 512;
const TILE_MAX_TEXTURE_SIZE = 2048;

let ioPromise = null;

async function getNodeIO() {
    if (!ioPromise) {
        ioPromise = (async () => {
            await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready, MeshoptSimplifier.ready]);
            return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
                'meshopt.decoder': MeshoptDecoder,
                'meshopt.encoder': MeshoptEncoder
            });
        })();
    }
    return ioPromise;
}

/**
 * Wrap a GLB byte buffer in an OGC 3D Tiles v1 b3dm container.
 * @param {Uint8Array} glbBytes
 * @returns {Buffer}
 */
export function wrapGlbInB3dm(glbBytes) {
    const glbBuf = Buffer.isBuffer(glbBytes) ? glbBytes : Buffer.from(glbBytes);
    const ftJsonRaw = Buffer.from('{"BATCH_LENGTH":0}', 'utf8');
    // Header is 28 bytes; pad featureTableJSON with spaces so 28 + ftJsonLen is 8-byte aligned.
    const ftJsonPad = (8 - ((28 + ftJsonRaw.length) % 8)) % 8;
    const ftJson = Buffer.concat([ftJsonRaw, Buffer.alloc(ftJsonPad, 0x20)]);
    const glbPad = (8 - (glbBuf.length % 8)) % 8;
    const totalLength = 28 + ftJson.length + glbBuf.length + glbPad;

    const header = Buffer.alloc(28);
    header.write('b3dm', 0, 4, 'ascii');
    header.writeUInt32LE(1, 4); // version
    header.writeUInt32LE(totalLength, 8);
    header.writeUInt32LE(ftJson.length, 12);
    header.writeUInt32LE(0, 16); // featureTableBinaryByteLength
    header.writeUInt32LE(0, 20); // batchTableJSONByteLength
    header.writeUInt32LE(0, 24); // batchTableBinaryByteLength

    return glbPad > 0
        ? Buffer.concat([header, ftJson, glbBuf, Buffer.alloc(glbPad, 0)])
        : Buffer.concat([header, ftJson, glbBuf]);
}

/**
 * Compute WGS84 ENU-to-ECEF column-major 4x4 transform matrix at (lng, lat, alt).
 * Matches `ecefTransformToLngLatAlt` in Felsverzeichnis.
 * @param {number} lng Degrees
 * @param {number} lat Degrees
 * @param {number} alt Meters above ellipsoid
 * @returns {number[]}
 */
export function lngLatAltToEcefTransform(lng, lat, alt = 0) {
    const lonRad = (lng * Math.PI) / 180;
    const latRad = (lat * Math.PI) / 180;
    const sinLat = Math.sin(latRad);
    const cosLat = Math.cos(latRad);
    const sinLon = Math.sin(lonRad);
    const cosLon = Math.cos(lonRad);

    const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    const x = (N + alt) * cosLat * cosLon;
    const y = (N + alt) * cosLat * sinLon;
    const z = (N * (1 - WGS84_E2) + alt) * sinLat;

    // Column-major: [east, north, up, origin]
    return [
        -sinLon,
        cosLon,
        0,
        0,
        -sinLat * cosLon,
        -sinLat * sinLon,
        cosLat,
        0,
        cosLat * cosLon,
        cosLat * sinLon,
        sinLat,
        0,
        x,
        y,
        z,
        1
    ];
}

/**
 * Convert a glTF Y-up bounding box into OGC 3D Tiles ENU `box` and WGS84 `region`.
 * glTF (x=East, y=Up, z=South) -> ENU (x=East, y=North=-z, z=Up=y).
 */
export function gltfBboxToBoundingVolumes(min, max, lng, lat, alt = 0) {
    const cx = (min[0] + max[0]) * 0.5;
    const cy = -(min[2] + max[2]) * 0.5;
    const cz = (min[1] + max[1]) * 0.5;
    const hx = Math.max(0.01, (max[0] - min[0]) * 0.5);
    const hy = Math.max(0.01, (max[2] - min[2]) * 0.5);
    const hz = Math.max(0.01, (max[1] - min[1]) * 0.5);

    const round4 = (v) => Math.round(v * 10000) / 10000;
    const box = [round4(cx), round4(cy), round4(cz), round4(hx), 0, 0, 0, round4(hy), 0, 0, 0, round4(hz)];

    const latRad = (lat * Math.PI) / 180;
    const lonRad = (lng * Math.PI) / 180;
    const metersPerLatRad = WGS84_A;
    const metersPerLonRad = WGS84_A * Math.max(1e-6, Math.cos(latRad));

    const west = lonRad + min[0] / metersPerLonRad;
    const east = lonRad + max[0] / metersPerLonRad;
    const south = latRad - max[2] / metersPerLatRad;
    const north = latRad - min[2] / metersPerLatRad;
    const minAlt = alt + min[1];
    const maxAlt = alt + max[1];

    return {
        box,
        region: [west, south, east, north, minAlt, maxAlt]
    };
}

/**
 * Extract geometry center [lng, lat] from a GeoJSON Point or Polygon.
 */
function getGeometryCenter(geometry) {
    if (!geometry || !geometry.type || !geometry.coordinates) return null;
    if (geometry.type === 'Point' && Array.isArray(geometry.coordinates) && geometry.coordinates.length >= 2) {
        const [lng, lat] = geometry.coordinates;
        if (Number.isFinite(lng) && Number.isFinite(lat)) return [lng, lat];
    }
    const ring =
        geometry.type === 'Polygon'
            ? geometry.coordinates[0]
            : geometry.type === 'MultiPolygon'
              ? geometry.coordinates[0]?.[0]
              : null;
    if (Array.isArray(ring) && ring.length > 0) {
        const pts =
            ring.length > 1 &&
            ring[0][0] === ring[ring.length - 1][0] &&
            ring[0][1] === ring[ring.length - 1][1]
                ? ring.slice(0, -1)
                : ring;
        let sumLng = 0;
        let sumLat = 0;
        let count = 0;
        for (const pt of pts) {
            if (Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
                sumLng += pt[0];
                sumLat += pt[1];
                count++;
            }
        }
        if (count > 0) return [sumLng / count, sumLat / count];
    }
    return null;
}

/**
 * Read metadata (name, coordinates, cragPath, topoUri) for a crag/sector folder.
 */
export async function resolveTilesetMetadata(dir, slug, dataDir) {
    const cragPath = dataDir ? path.relative(dataDir, dir).replace(/\\/g, '/') : slug;
    const topoFile = `${slug}-topo.json`;
    const entryFile = `${slug}.json`;
    const topoPath = path.join(dir, topoFile);
    const entryPath = path.join(dir, entryFile);

    let topo = null;
    let entry = null;
    try {
        topo = JSON.parse(await fs.promises.readFile(topoPath, 'utf8'));
    } catch {
        // Optional topo file
    }
    try {
        entry = JSON.parse(await fs.promises.readFile(entryPath, 'utf8'));
    } catch {
        // Optional entry file
    }

    let coordinates = null;
    if (
        Array.isArray(topo?.coordinates) &&
        topo.coordinates.length >= 2 &&
        Number.isFinite(Number(topo.coordinates[0])) &&
        Number.isFinite(Number(topo.coordinates[1]))
    ) {
        coordinates = [
            Number(topo.coordinates[0]),
            Number(topo.coordinates[1]),
            Number.isFinite(Number(topo.coordinates[2])) ? Number(topo.coordinates[2]) : 0
        ];
    } else {
        const center = getGeometryCenter(entry?.geometry || entry?.properties?.geometry);
        if (center) {
            coordinates = [center[0], center[1], 0];
        }
    }

    return {
        cragId: slug,
        cragPath,
        name: entry?.properties?.name || topo?.name || slug,
        coordinates,
        topoUri: topo ? topoFile : undefined
    };
}

/**
 * Multiply a 4x4 column-major matrix by a 3D point (x, y, z, 1).
 */
function transformPoint(m, x, y, z, out, outOffset) {
    out[outOffset] = m[0] * x + m[4] * y + m[8] * z + m[12];
    out[outOffset + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    out[outOffset + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

/**
 * Read an accessor's elements as a dense Float32Array, de-normalizing quantized
 * accessors (e.g. KHR_mesh_quantization INT16/UINT16 with normalized=true).
 */
function readAccessorFloat32(acc) {
    if (!acc) return null;
    const count = acc.getCount();
    const elemSize = acc.getElementSize();
    const arr = acc.getArray();
    if (!arr || count === 0) return null;
    if (!acc.getNormalized() && arr instanceof Float32Array) {
        return arr;
    }
    const out = new Float32Array(count * elemSize);
    const tmp = new Array(elemSize);
    for (let i = 0; i < count; i++) {
        acc.getElement(i, tmp);
        const base = i * elemSize;
        for (let k = 0; k < elemSize; k++) {
            out[base + k] = tmp[k];
        }
    }
    return out;
}

/**
 * Bake world node transforms into a flat list of world-space positions (Float32Array)
 * and compute the overall glTF Y-up bounding box.
 */
function extractWorldPositionsAndBbox(doc) {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    const chunks = [];
    let totalVerts = 0;

    const visitNode = (node) => {
        const mesh = node.getMesh();
        if (mesh) {
            const worldMat = node.getWorldMatrix();
            for (const prim of mesh.listPrimitives()) {
                const posAcc = prim.getAttribute('POSITION');
                const arr = readAccessorFloat32(posAcc);
                if (!arr) continue;
                const count = posAcc.getCount();
                const out = new Float32Array(count * 3);
                for (let i = 0; i < count; i++) {
                    const ix = i * 3;
                    transformPoint(worldMat, arr[ix], arr[ix + 1], arr[ix + 2], out, ix);
                    const vx = out[ix];
                    const vy = out[ix + 1];
                    const vz = out[ix + 2];
                    if (vx < min[0]) min[0] = vx;
                    if (vy < min[1]) min[1] = vy;
                    if (vz < min[2]) min[2] = vz;
                    if (vx > max[0]) max[0] = vx;
                    if (vy > max[1]) max[1] = vy;
                    if (vz > max[2]) max[2] = vz;
                }
                chunks.push(out);
                totalVerts += count;
            }
        }
        for (const child of node.listChildren()) {
            visitNode(child);
        }
    };

    const root = doc.getRoot();
    const scenes = root.listScenes();
    if (scenes.length > 0) {
        for (const scene of scenes) {
            for (const child of scene.listChildren()) visitNode(child);
        }
    } else {
        for (const node of root.listNodes()) {
            if (!node.getParentNode()) visitNode(node);
        }
    }

    if (totalVerts === 0) return null;

    const positions = new Float32Array(totalVerts * 3);
    let offset = 0;
    for (const chunk of chunks) {
        positions.set(chunk, offset);
        offset += chunk.length;
    }
    return { positions, bbox: { min, max } };
}

/**
 * Compute 2D Euclidean distance (in meters) from a boolean mask via multi-pass chamfer/BFS.
 */
function computeDistanceFieldMeters(mask, cols, rows, cellW, cellH, targetValue) {
    const size = cols * rows;
    const dist = new Float32Array(size);
    const INF = 1e9;
    for (let i = 0; i < size; i++) {
        dist[i] = mask[i] === targetValue ? 0 : INF;
    }
    const diag = Math.hypot(cellW, cellH);

    // Forward pass
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const idx = r * cols + c;
            let d = dist[idx];
            if (c > 0) d = Math.min(d, dist[idx - 1] + cellW);
            if (r > 0) d = Math.min(d, dist[idx - cols] + cellH);
            if (r > 0 && c > 0) d = Math.min(d, dist[idx - cols - 1] + diag);
            if (r > 0 && c + 1 < cols) d = Math.min(d, dist[idx - cols + 1] + diag);
            dist[idx] = d;
        }
    }
    // Backward pass
    for (let r = rows - 1; r >= 0; r--) {
        for (let c = cols - 1; c >= 0; c--) {
            const idx = r * cols + c;
            let d = dist[idx];
            if (c + 1 < cols) d = Math.min(d, dist[idx + 1] + cellW);
            if (r + 1 < rows) d = Math.min(d, dist[idx + cols] + cellH);
            if (r + 1 < rows && c + 1 < cols) d = Math.min(d, dist[idx + cols + 1] + diag);
            if (r + 1 < rows && c > 0) d = Math.min(d, dist[idx + cols - 1] + diag);
            dist[idx] = d;
        }
    }
    return dist;
}

/**
 * Build the 64x64 `terrainCarve` grid expected by Felsverzeichnis's `dem-carve.ts`
 * and `applyGroundSeamBlendShader` in `tiles-3d-format.ts`.
 */
export function buildTerrainCarveGrid(positions, bbox) {
    const cols = CARVE_GRID_SIZE;
    const rows = CARVE_GRID_SIZE;
    const size = cols * rows;
    const pad = CARVE_PAD_METERS;

    const round3 = (v) => Math.round(v * 1000) / 1000;
    const minX = round3(bbox.min[0] - pad);
    const maxX = round3(bbox.max[0] + pad);
    const minZ = round3(bbox.min[2] - pad);
    const maxZ = round3(bbox.max[2] + pad);
    const minY = round3(bbox.min[1] - CARVE_FLOOR_DROP);
    const maxY = round3(bbox.max[1]);

    const spanX = Math.max(1e-3, maxX - minX);
    const spanZ = Math.max(1e-3, maxZ - minZ);
    const spanY = Math.max(1e-3, maxY - minY);
    const cellW = spanX / cols;
    const cellH = spanZ / rows;

    const rawFloor = new Float32Array(size);
    rawFloor.fill(Infinity);
    const rawOccupied = new Uint8Array(size);

    for (let i = 0; i < positions.length; i += 3) {
        const vx = positions[i];
        const vy = positions[i + 1];
        const vz = positions[i + 2];
        const c = Math.max(0, Math.min(cols - 1, Math.floor(((vx - minX) / spanX) * cols)));
        const r = Math.max(0, Math.min(rows - 1, Math.floor(((vz - minZ) / spanZ) * rows)));
        const idx = r * cols + c;
        rawOccupied[idx] = 1;
        if (vy < rawFloor[idx]) rawFloor[idx] = vy;
    }

    // Morphological 1-cell closing so tiny gaps inside the rock footprint are filled
    const dilated = new Uint8Array(size);
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const idx = r * cols + c;
            if (rawOccupied[idx]) {
                dilated[idx] = 1;
                continue;
            }
            let hit = 0;
            for (let dr = -1; dr <= 1 && !hit; dr++) {
                const nr = r + dr;
                if (nr < 0 || nr >= rows) continue;
                for (let dc = -1; dc <= 1; dc++) {
                    const nc = c + dc;
                    if (nc < 0 || nc >= cols) continue;
                    if (rawOccupied[nr * cols + nc]) {
                        hit = 1;
                        break;
                    }
                }
            }
            dilated[idx] = hit;
        }
    }
    const occupied = new Uint8Array(size);
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const idx = r * cols + c;
            if (rawOccupied[idx]) {
                occupied[idx] = 1;
                continue;
            }
            let allNeighbors = 1;
            for (let dr = -1; dr <= 1 && allNeighbors; dr++) {
                const nr = r + dr;
                if (nr < 0 || nr >= rows) {
                    allNeighbors = 0;
                    break;
                }
                for (let dc = -1; dc <= 1; dc++) {
                    const nc = c + dc;
                    if (nc < 0 || nc >= cols || !dilated[nr * cols + nc]) {
                        allNeighbors = 0;
                        break;
                    }
                }
            }
            occupied[idx] = allNeighbors;
        }
    }

    // Initialize floor height grid and diffuse outward into unoccupied skirt cells
    const floorY = new Float32Array(size);
    const known = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
        if (Number.isFinite(rawFloor[i])) {
            floorY[i] = Math.max(minY, rawFloor[i] - 0.35);
            known[i] = 1;
        } else {
            floorY[i] = minY;
        }
    }

    // Iterative neighbor diffusion to extrapolate base elevation smoothly into the 12m skirt
    const nextFloor = new Float32Array(size);
    const nextKnown = new Uint8Array(size);
    const maxIters = Math.max(cols, rows);
    for (let iter = 0; iter < maxIters; iter++) {
        let changed = false;
        nextFloor.set(floorY);
        nextKnown.set(known);
        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const idx = r * cols + c;
                if (known[idx]) continue;
                let sum = 0;
                let count = 0;
                if (c > 0 && known[idx - 1]) {
                    sum += floorY[idx - 1];
                    count++;
                }
                if (c + 1 < cols && known[idx + 1]) {
                    sum += floorY[idx + 1];
                    count++;
                }
                if (r > 0 && known[idx - cols]) {
                    sum += floorY[idx - cols];
                    count++;
                }
                if (r + 1 < rows && known[idx + cols]) {
                    sum += floorY[idx + cols];
                    count++;
                }
                if (count > 0) {
                    nextFloor[idx] = sum / count;
                    nextKnown[idx] = 1;
                    changed = true;
                }
            }
        }
        floorY.set(nextFloor);
        known.set(nextKnown);
        if (!changed) break;
    }

    // Light 3-pass smoothing on outer skirt cells
    for (let pass = 0; pass < 3; pass++) {
        nextFloor.set(floorY);
        for (let r = 1; r < rows - 1; r++) {
            for (let c = 1; c < cols - 1; c++) {
                const idx = r * cols + c;
                if (rawOccupied[idx]) continue;
                nextFloor[idx] =
                    (floorY[idx] * 2 +
                        floorY[idx - 1] +
                        floorY[idx + 1] +
                        floorY[idx - cols] +
                        floorY[idx + cols]) /
                    6;
            }
        }
        floorY.set(nextFloor);
    }

    const distOutside = computeDistanceFieldMeters(occupied, cols, rows, cellW, cellH, 1);
    const distInside = computeDistanceFieldMeters(occupied, cols, rows, cellW, cellH, 0);

    const bytes = Buffer.alloc(size * 3);
    const featherMeters = Math.max(2.0, Math.min(4.0, Math.min(cellW, cellH) * 2.5));
    for (let i = 0; i < size; i++) {
        const hNorm = Math.max(0, Math.min(1, (floorY[i] - minY) / spanY));
        const hByte = Math.round(hNorm * 255);

        let modeByte = 128;
        let edgeAlphaByte = 0;
        if (occupied[i]) {
            const innerBlend = Math.min(1, distInside[i] / featherMeters);
            // Inside footprint: conform terrain (< 128, strongest deep inside)
            const conformStrength = 0.35 + 0.65 * innerBlend;
            modeByte = Math.max(0, Math.min(127, Math.round(128 - conformStrength * 128)));
            edgeAlphaByte = Math.max(0, Math.min(255, Math.round(innerBlend * 255)));
        } else if (distOutside[i] < pad) {
            // Outer halo: raise terrain gently to meet the rock base (> 128)
            const t = 1 - distOutside[i] / pad;
            const raiseStrength = t * t;
            modeByte = Math.max(128, Math.min(255, Math.round(128 + raiseStrength * 124)));
            edgeAlphaByte = 0;
        }

        bytes[i * 3] = hByte;
        bytes[i * 3 + 1] = modeByte;
        bytes[i * 3 + 2] = edgeAlphaByte;
    }

    return {
        cols,
        rows,
        minX,
        maxX,
        minZ,
        maxZ,
        minY,
        maxY,
        data: bytes.toString('base64')
    };
}

/**
 * Count total triangles across all mesh primitives in a Document.
 */
function countDocumentTriangles(doc) {
    let tris = 0;
    for (const mesh of doc.getRoot().listMeshes()) {
        for (const prim of mesh.listPrimitives()) {
            const indices = prim.getIndices();
            if (indices) {
                tris += Math.floor(indices.getCount() / 3);
            } else {
                const pos = prim.getAttribute('POSITION');
                if (pos) tris += Math.floor(pos.getCount() / 3);
            }
        }
    }
    return tris;
}

/**
 * Bake node transforms into a single flattened root-space Document with one mesh
 * per material so spatial splitting and LOD simplification are deterministic.
 */
function buildQuadrantDocument(sourceDoc, quadrantIndex, midX, midZ, tileName) {
    const outDoc = new Document();
    outDoc.getRoot().getAsset().generator = 'Felsverzeichnis 3D Tiles Converter';
    const outBuf = outDoc.createBuffer();
    const outScene = outDoc.createScene(tileName);
    const outMesh = outDoc.createMesh(tileName);
    const outNode = outDoc.createNode(tileName).setMesh(outMesh);
    outScene.addChild(outNode);
    outDoc.getRoot().setDefaultScene(outScene);

    // Clone textures and materials lazily
    const textureMap = new Map();
    const materialMap = new Map();
    let usesWebP = false;

    const cloneTexture = (srcTex) => {
        if (!srcTex) return null;
        if (textureMap.has(srcTex)) return textureMap.get(srcTex);
        const img = srcTex.getImage();
        const mime = srcTex.getMimeType();
        if (mime === 'image/webp') usesWebP = true;
        const dstTex = outDoc.createTexture(srcTex.getName());
        if (img) dstTex.setImage(new Uint8Array(img));
        if (mime) dstTex.setMimeType(mime);
        textureMap.set(srcTex, dstTex);
        return dstTex;
    };

    const cloneMaterial = (srcMat) => {
        if (!srcMat) return null;
        if (materialMap.has(srcMat)) return materialMap.get(srcMat);
        const dstMat = outDoc
            .createMaterial(srcMat.getName())
            .setBaseColorFactor(srcMat.getBaseColorFactor())
            .setMetallicFactor(srcMat.getMetallicFactor())
            .setRoughnessFactor(srcMat.getRoughnessFactor())
            .setEmissiveFactor(srcMat.getEmissiveFactor())
            .setDoubleSided(srcMat.getDoubleSided())
            .setAlphaMode(srcMat.getAlphaMode())
            .setAlphaCutoff(srcMat.getAlphaCutoff());
        const baseTex = cloneTexture(srcMat.getBaseColorTexture());
        if (baseTex) dstMat.setBaseColorTexture(baseTex);
        const normTex = cloneTexture(srcMat.getNormalTexture());
        if (normTex) dstMat.setNormalTexture(normTex);
        const mrTex = cloneTexture(srcMat.getMetallicRoughnessTexture());
        if (mrTex) dstMat.setMetallicRoughnessTexture(mrTex);
        materialMap.set(srcMat, dstMat);
        return dstMat;
    };

    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    let totalTriangles = 0;

    const wantEast = (quadrantIndex & 1) === 1;
    const wantSouth = (quadrantIndex & 2) === 2;

    const visitNode = (node) => {
        const mesh = node.getMesh();
        if (mesh) {
            const worldMat = node.getWorldMatrix();
            // Upper 3x3 for transforming normals
            const nm0 = worldMat[0],
                nm1 = worldMat[1],
                nm2 = worldMat[2];
            const nm4 = worldMat[4],
                nm5 = worldMat[5],
                nm6 = worldMat[6];
            const nm8 = worldMat[8],
                nm9 = worldMat[9],
                nm10 = worldMat[10];

            for (const prim of mesh.listPrimitives()) {
                if (prim.getMode() !== 4) continue; // TRIANGLES only
                const posAcc = prim.getAttribute('POSITION');
                const posArr = readAccessorFloat32(posAcc);
                if (!posArr) continue;
                const vertCount = posAcc.getCount();

                const normArr = readAccessorFloat32(prim.getAttribute('NORMAL'));
                const uvArr = readAccessorFloat32(prim.getAttribute('TEXCOORD_0'));
                const idxAcc = prim.getIndices();
                const idxArr = idxAcc?.getArray() ?? null;
                const triCount = idxArr ? Math.floor(idxArr.length / 3) : Math.floor(vertCount / 3);

                // Transform positions once for this primitive
                const worldPos = new Float32Array(vertCount * 3);
                for (let i = 0; i < vertCount; i++) {
                    const ix = i * 3;
                    transformPoint(worldMat, posArr[ix], posArr[ix + 1], posArr[ix + 2], worldPos, ix);
                }

                // Collect triangles whose centroid falls in this quadrant
                const selectedTris = [];
                for (let t = 0; t < triCount; t++) {
                    const i0 = idxArr ? idxArr[t * 3] : t * 3;
                    const i1 = idxArr ? idxArr[t * 3 + 1] : t * 3 + 1;
                    const i2 = idxArr ? idxArr[t * 3 + 2] : t * 3 + 2;
                    const cx = (worldPos[i0 * 3] + worldPos[i1 * 3] + worldPos[i2 * 3]) / 3;
                    const cz = (worldPos[i0 * 3 + 2] + worldPos[i1 * 3 + 2] + worldPos[i2 * 3 + 2]) / 3;
                    const isEast = cx >= midX;
                    const isSouth = cz >= midZ;
                    if (isEast === wantEast && isSouth === wantSouth) {
                        selectedTris.push(i0, i1, i2);
                    }
                }

                if (selectedTris.length === 0) continue;
                totalTriangles += selectedTris.length / 3;

                // Remap referenced vertices densely
                const remap = new Int32Array(vertCount);
                remap.fill(-1);
                const usedVerts = [];
                const newIndices = new Uint32Array(selectedTris.length);
                for (let k = 0; k < selectedTris.length; k++) {
                    const oldIdx = selectedTris[k];
                    let mapped = remap[oldIdx];
                    if (mapped === -1) {
                        mapped = usedVerts.length;
                        remap[oldIdx] = mapped;
                        usedVerts.push(oldIdx);
                    }
                    newIndices[k] = mapped;
                }

                const newCount = usedVerts.length;
                const newPos = new Float32Array(newCount * 3);
                const newNorm = normArr ? new Float32Array(newCount * 3) : null;
                const newUv = uvArr ? new Float32Array(newCount * 2) : null;

                for (let j = 0; j < newCount; j++) {
                    const oldIdx = usedVerts[j];
                    const vx = worldPos[oldIdx * 3];
                    const vy = worldPos[oldIdx * 3 + 1];
                    const vz = worldPos[oldIdx * 3 + 2];
                    newPos[j * 3] = vx;
                    newPos[j * 3 + 1] = vy;
                    newPos[j * 3 + 2] = vz;
                    if (vx < min[0]) min[0] = vx;
                    if (vy < min[1]) min[1] = vy;
                    if (vz < min[2]) min[2] = vz;
                    if (vx > max[0]) max[0] = vx;
                    if (vy > max[1]) max[1] = vy;
                    if (vz > max[2]) max[2] = vz;

                    if (newNorm) {
                        const nx = normArr[oldIdx * 3];
                        const ny = normArr[oldIdx * 3 + 1];
                        const nz = normArr[oldIdx * 3 + 2];
                        const tx = nm0 * nx + nm4 * ny + nm8 * nz;
                        const ty = nm1 * nx + nm5 * ny + nm9 * nz;
                        const tz = nm2 * nx + nm6 * ny + nm10 * nz;
                        const len = Math.hypot(tx, ty, tz) || 1;
                        newNorm[j * 3] = tx / len;
                        newNorm[j * 3 + 1] = ty / len;
                        newNorm[j * 3 + 2] = tz / len;
                    }
                    if (newUv) {
                        newUv[j * 2] = uvArr[oldIdx * 2];
                        newUv[j * 2 + 1] = uvArr[oldIdx * 2 + 1];
                    }
                }

                const outPrim = outDoc.createPrimitive();
                outPrim.setAttribute('POSITION', outDoc.createAccessor().setType('VEC3').setArray(newPos).setBuffer(outBuf));
                if (newNorm) {
                    outPrim.setAttribute('NORMAL', outDoc.createAccessor().setType('VEC3').setArray(newNorm).setBuffer(outBuf));
                }
                if (newUv) {
                    outPrim.setAttribute('TEXCOORD_0', outDoc.createAccessor().setType('VEC2').setArray(newUv).setBuffer(outBuf));
                }
                const idxTyped = newCount <= 65535 ? new Uint16Array(newIndices) : newIndices;
                outPrim.setIndices(outDoc.createAccessor().setType('SCALAR').setArray(idxTyped).setBuffer(outBuf));
                const mat = cloneMaterial(prim.getMaterial());
                if (mat) outPrim.setMaterial(mat);
                outMesh.addPrimitive(outPrim);
            }
        }
        for (const child of node.listChildren()) visitNode(child);
    };

    const scenes = sourceDoc.getRoot().listScenes();
    if (scenes.length > 0) {
        for (const scene of scenes) {
            for (const child of scene.listChildren()) visitNode(child);
        }
    } else {
        for (const node of sourceDoc.getRoot().listNodes()) {
            if (!node.getParentNode()) visitNode(node);
        }
    }

    if (totalTriangles === 0) return null;
    if (usesWebP) outDoc.createExtension(EXTTextureWebP);
    return { doc: outDoc, bbox: { min, max }, triangles: totalTriangles };
}

/**
 * Simplify a Document if its triangle count exceeds `targetTriangles`.
 */
async function simplifyIfNeeded(doc, targetTriangles) {
    const current = countDocumentTriangles(doc);
    if (current <= targetTriangles) return;
    const ratio = Math.max(0.05, Math.min(0.95, targetTriangles / current));
    await doc.transform(
        weld(),
        simplify({
            simplifier: MeshoptSimplifier,
            ratio,
            error: 0.01
        }),
        prune()
    );
}

/**
 * Build the `tileset.json` object from geometry metadata and child descriptors.
 */
export function buildTilesetJson({ metadata, bbox, terrainCarve, children }) {
    const [lng, lat, alt] = metadata.coordinates;
    const rootVol = gltfBboxToBoundingVolumes(bbox.min, bbox.max, lng, lat, alt);
    const transform = lngLatAltToEcefTransform(lng, lat, alt);

    return {
        asset: {
            version: '1.0',
            tilesetVersion: '1.0.0',
            gltfUpAxis: 'Y'
        },
        properties: {
            longitude: { minimum: lng, maximum: lng },
            latitude: { minimum: lat, maximum: lat },
            altitude: { minimum: alt + bbox.min[1], maximum: alt + bbox.max[1] }
        },
        extras: {
            cragId: metadata.cragId,
            cragPath: metadata.cragPath,
            name: metadata.name,
            coordinates: [lng, lat, alt],
            ...(metadata.topoUri ? { topoUri: metadata.topoUri } : {}),
            boundingBoxGltf: bbox,
            ...(terrainCarve ? { terrainCarve } : {})
        },
        geometricError: 64,
        root: {
            transform,
            boundingVolume: rootVol,
            geometricError: children.length > 0 ? 12 : 0,
            refine: 'REPLACE',
            content: {
                uri: 'lod0.b3dm',
                boundingVolume: { box: rootVol.box }
            },
            ...(children.length > 0
                ? {
                      children: children.map((child) => {
                          const vol = gltfBboxToBoundingVolumes(child.bbox.min, child.bbox.max, lng, lat, alt);
                          return {
                              boundingVolume: vol,
                              geometricError: 0,
                              refine: 'REPLACE',
                              content: {
                                  uri: child.uri,
                                  boundingVolume: { box: vol.box }
                              }
                          };
                      })
                  }
                : {})
        }
    };
}

/**
 * Generate OGC 3D Tileset (`tileset.json`, `lod0.b3dm`, `tile_*.b3dm`) for a `<slug>.glb` file.
 * Returns null if the folder has no georeferenced coordinates or empty geometry.
 *
 * @param {string} glbPath
 * @param {{ dataDir?: string, lowGlbPath?: string }} [options]
 */
export async function generate3DTileset(glbPath, { dataDir, lowGlbPath } = {}) {
    const dir = path.dirname(glbPath);
    const slug = path.basename(glbPath, path.extname(glbPath));
    const metadata = await resolveTilesetMetadata(dir, slug, dataDir);
    if (!metadata.coordinates) return null;

    const io = await getNodeIO();
    const sourceDoc = await io.read(glbPath);
    const extracted = extractWorldPositionsAndBbox(sourceDoc);
    if (!extracted) return null;

    const { positions, bbox } = extracted;
    const terrainCarve = buildTerrainCarveGrid(positions, bbox);

    // Compress source textures once to WebP (<= 2048px) before splitting into high-res tiles
    if (sourceDoc.getRoot().listTextures().length > 0) {
        await sourceDoc.transform(
            textureCompress({
                encoder: sharp,
                targetFormat: 'webp',
                resize: [TILE_MAX_TEXTURE_SIZE, TILE_MAX_TEXTURE_SIZE],
                quality: 82
            })
        );
    }

    // 1. Generate LOD0 (simplified + 512px WebP textures)
    let lod0Doc;
    const candidateLow = lowGlbPath ?? path.join(dir, `${slug}-low.glb`);
    if (candidateLow && fs.existsSync(candidateLow)) {
        lod0Doc = await io.read(candidateLow);
    } else {
        lod0Doc = cloneDocument(sourceDoc);
    }
    lod0Doc.getRoot().getAsset().generator = 'Felsverzeichnis 3D Tiles Converter';
    if (lod0Doc.getRoot().listTextures().length > 0) {
        await lod0Doc.transform(
            textureCompress({
                encoder: sharp,
                targetFormat: 'webp',
                resize: [LOD0_MAX_TEXTURE_SIZE, LOD0_MAX_TEXTURE_SIZE],
                quality: 78
            })
        );
    }
    await simplifyIfNeeded(lod0Doc, LOD0_TARGET_TRIANGLES);
    const lod0Glb = await io.writeBinary(lod0Doc);
    const lod0B3dm = wrapGlbInB3dm(lod0Glb);
    await fs.promises.writeFile(path.join(dir, 'lod0.b3dm'), lod0B3dm);

    // 2. Generate 2x2 spatial high-res tiles when the source mesh is denser than LOD0
    const children = [];
    const writtenTileUris = new Set();
    const totalTris = countDocumentTriangles(sourceDoc);
    if (totalTris > LOD0_TARGET_TRIANGLES) {
        const midX = (bbox.min[0] + bbox.max[0]) * 0.5;
        const midZ = (bbox.min[2] + bbox.max[2]) * 0.5;
        let tileIdx = 0;
        for (let q = 0; q < 4; q++) {
            const tileUri = `tile_${tileIdx}.b3dm`;
            const built = buildQuadrantDocument(sourceDoc, q, midX, midZ, `${slug}_tile_${tileIdx}`);
            if (!built) continue;
            await simplifyIfNeeded(built.doc, TILE_MAX_TRIANGLES);
            const tileGlb = await io.writeBinary(built.doc);
            await fs.promises.writeFile(path.join(dir, tileUri), wrapGlbInB3dm(tileGlb));
            children.push({ uri: tileUri, bbox: built.bbox });
            writtenTileUris.add(tileUri);
            tileIdx++;
        }
    }

    // Remove any leftover tile_*.b3dm files from a previous generation
    const existingEntries = await fs.promises.readdir(dir);
    for (const name of existingEntries) {
        if (/^tile_\d+\.b3dm$/i.test(name) && !writtenTileUris.has(name)) {
            await fs.promises.rm(path.join(dir, name), { force: true });
        }
    }

    // 3. Write tileset.json
    const tileset = buildTilesetJson({ metadata, bbox, terrainCarve, children });
    const tilesetPath = path.join(dir, 'tileset.json');
    await fs.promises.writeFile(tilesetPath, JSON.stringify(tileset, null, 2));

    return {
        tilesetPath,
        tileFiles: ['lod0.b3dm', ...writtenTileUris],
        coordinates: metadata.coordinates,
        bbox
    };
}

/**
 * Keep `tileset.json` in sync when `<slug>-topo.json` or `<slug>.json` is updated.
 * - If `<slug>.glb` exists and `tileset.json` does not yet exist, generates the full tileset.
 * - If `tileset.json` already exists and coordinates/name changed, updates `tileset.json` in place.
 */
export async function syncTilesetMetadata(dir, slug, dataDir, { generate = generate3DTileset } = {}) {
    const glbPath = path.join(dir, `${slug}.glb`);
    if (!fs.existsSync(glbPath)) return false;

    const tilesetPath = path.join(dir, 'tileset.json');
    if (!fs.existsSync(tilesetPath)) {
        const result = await generate(glbPath, { dataDir });
        return Boolean(result);
    }

    const metadata = await resolveTilesetMetadata(dir, slug, dataDir);
    if (!metadata.coordinates) return false;

    try {
        const current = JSON.parse(await fs.promises.readFile(tilesetPath, 'utf8'));
        const prevCoords = current.extras?.coordinates;
        const coordsSame =
            Array.isArray(prevCoords) &&
            prevCoords.length >= 3 &&
            prevCoords[0] === metadata.coordinates[0] &&
            prevCoords[1] === metadata.coordinates[1] &&
            prevCoords[2] === metadata.coordinates[2];
        const nameSame = current.extras?.name === metadata.name;
        const topoSame = current.extras?.topoUri === metadata.topoUri;
        if (coordsSame && nameSame && topoSame) return false;

        const bbox = current.extras?.boundingBoxGltf;
        if (!bbox?.min || !bbox?.max) return false;

        const [lng, lat, alt] = metadata.coordinates;
        const rootVol = gltfBboxToBoundingVolumes(bbox.min, bbox.max, lng, lat, alt);
        current.properties = {
            longitude: { minimum: lng, maximum: lng },
            latitude: { minimum: lat, maximum: lat },
            altitude: { minimum: alt + bbox.min[1], maximum: alt + bbox.max[1] }
        };
        current.extras = {
            ...current.extras,
            cragId: metadata.cragId,
            cragPath: metadata.cragPath,
            name: metadata.name,
            coordinates: [lng, lat, alt],
            ...(metadata.topoUri ? { topoUri: metadata.topoUri } : {})
        };
        if (current.root) {
            current.root.transform = lngLatAltToEcefTransform(lng, lat, alt);
            current.root.boundingVolume = rootVol;
            if (current.root.content) {
                current.root.content.boundingVolume = { box: rootVol.box };
            }
        }
        await fs.promises.writeFile(tilesetPath, JSON.stringify(current, null, 2));
        return true;
    } catch {
        return false;
    }
}

/**
 * Remove generated 3D tileset artifacts from a crag/sector folder (e.g. when `<slug>.glb` is deleted).
 */
export async function cleanup3DTileset(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = await fs.promises.readdir(dir);
    for (const name of entries) {
        if (name === 'tileset.json' || name === 'lod0.b3dm' || /^tile_\d+\.b3dm$/i.test(name)) {
            await fs.promises.rm(path.join(dir, name), { force: true });
        }
    }
}
