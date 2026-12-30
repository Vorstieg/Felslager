#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import 'dotenv/config';
import { loadConfig } from '../config.js';
import { computeFolderHash, rebuildManifest } from '../index.js';
import { generate3DTileset } from '../tiles-3d.js';

const args = process.argv.slice(2);
const force = args.includes('--force');
const filterPaths = args.filter((arg) => !arg.startsWith('--'));

const config = loadConfig();
const dataDir = fs.realpathSync(config.dataDir);

async function findGlbTargets(rootDir) {
    const targets = [];
    const walk = async (dir) => {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        const dirSlug = path.basename(dir);
        for (const entry of entries) {
            if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else if (entry.name === `${dirSlug}.glb`) {
                targets.push(fullPath);
            }
        }
    };
    await walk(rootDir);
    return targets;
}

const searchRoots =
    filterPaths.length > 0
        ? filterPaths.map((p) => (path.isAbsolute(p) ? p : path.join(dataDir, p)))
        : [dataDir];

let generatedCount = 0;
let skippedCount = 0;
let failedCount = 0;

for (const root of searchRoots) {
    if (!fs.existsSync(root)) {
        console.error(`[tiles:3d] Path not found: ${root}`);
        failedCount++;
        continue;
    }
    const stat = await fs.promises.stat(root);
    const glbs = stat.isDirectory() ? await findGlbTargets(root) : [root];
    for (const glbPath of glbs) {
        const dir = path.dirname(glbPath);
        const rel = path.relative(dataDir, dir);
        const tilesetPath = path.join(dir, 'tileset.json');
        if (!force && fs.existsSync(tilesetPath)) {
            console.log(`[tiles:3d] Skipping ${rel} (tileset.json already exists; use --force to regenerate)`);
            skippedCount++;
            continue;
        }
        try {
            console.log(`[tiles:3d] Generating 3D tileset for ${rel}...`);
            const result = await generate3DTileset(glbPath, { dataDir });
            if (!result) {
                console.warn(`[tiles:3d] Skipped ${rel}: missing coordinates or empty mesh`);
                skippedCount++;
                continue;
            }
            await fs.promises.writeFile(path.join(dir, 'hash.txt'), await computeFolderHash(dir));
            console.log(`[tiles:3d] Wrote ${result.tileFiles.length} tile(s) + tileset.json for ${rel}`);
            generatedCount++;
        } catch (err) {
            console.error(`[tiles:3d] Failed for ${rel}:`, err);
            failedCount++;
        }
    }
}

if (generatedCount > 0) {
    await rebuildManifest(dataDir);
}

console.log(
    `[tiles:3d] Done: ${generatedCount} generated, ${skippedCount} skipped, ${failedCount} failed.`
);
if (failedCount > 0) process.exitCode = 1;
