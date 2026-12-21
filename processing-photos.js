import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail } from './storage-utils.js';

const day = 24 * 60 * 60 * 1000;

function photoOptions(query) {
  if (query.mode !== undefined) {
    if (query.mode !== 'structures') fail('INVALID_MODE');
    return { mode: 'structures' };
  }
  if (query.points !== undefined) {
    let points;
    try { points = JSON.parse(query.points); } catch { fail('INVALID_POINTS'); }
    const normalized = value => Number.isFinite(value) && value >= 0 && value <= 1;
    if (!Array.isArray(points) || points.length > 32 ||
        !points.every(p => Array.isArray(p) && p.length === 3 && normalized(p[0]) && normalized(p[1]) && [0, 1].includes(p[2])) ||
        !points.some(p => p[2] === 1)) fail('INVALID_POINTS');
    return { points };
  }
  const threshold = (value, min) => {
    if (typeof value !== 'string' || !value.trim() || !Number.isFinite(+value) || +value < min || +value > 1)
      fail('INVALID_THRESHOLD');
    return +value;
  };
  if (!['true', 'false'].includes(query.multiScale ?? 'false')) fail('INVALID_SCALE');
  return { confidence: threshold(query.confidence ?? '0.3', 0.01), iou: threshold(query.iou ?? '0.5', 0),
    multiScale: query.multiScale === 'true' };
}

export function registerPhotos(router, { directory, jobDir, readPhoto, admit, prefect, requireRun, save }) {
  const remove = id => fs.rm(jobDir(id), { recursive: true, force: true });
  const input = id => path.join(jobDir(id), 'photo');
  const inputsDir = id => path.join(jobDir(id), 'inputs');
  const stitchedPath = id => path.join(jobDir(id), 'stitched.jpg');
  const cleanInputs = id => Promise.all([
    fs.rm(input(id), { force: true }),
    fs.rm(inputsDir(id), { recursive: true, force: true })
  ]);
  const owned = async req => {
    const job = await readPhoto(req.params.id);
    if (!req.userId || job.owner !== req.userId) fail('JOB_NOT_FOUND', 404);
    return job;
  };
  const describe = ({ id, status, progress, result, cancelRequested }) => ({ id, status, progress, result, cancelRequested });

  // Expire abandoned uploads even when a client disconnected before receiving its ID.
  async function expire() {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('photo-')) continue;
      const stat = await fs.stat(jobDir(entry.name)).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > day) {
        const job = await readPhoto(entry.name).catch(() => null);
        if (job?.status === 'queued') await prefect.state(job.flowRunId, 'CANCELLED');
        if (job && job.status !== 'processing') await remove(job.id);
      }
    }
  }
  const sweep = () => expire().catch(error => console.error('Photo cleanup failed', error));
  sweep();
  setInterval(sweep, 60 * 60 * 1000).unref();

  router.post('/photos', express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '50mb', inflate: false }), async (req, res) => {
    if (!req.userId) fail('AUTH_REQUIRED', 401);
    if (!Buffer.isBuffer(req.body) || !req.body.length) fail('INVALID_PHOTO');
    const job = { id: 'photo-' + crypto.randomUUID(), owner: req.userId, options: photoOptions(req.query),
      startStep: 'photo', phase: 'detection', status: 'queued', stage: 'queued', progress: 0,
      createdAt: new Date().toISOString() };
    await admit(job, () => fs.writeFile(input(job.id), req.body, { mode: 0o600, flag: 'wx' }));
    res.status(202).json(describe(job));
  });
  router.post('/photos/stitch', express.json({ limit: '4kb' }), async (req, res) => {
    if (!req.userId) fail('AUTH_REQUIRED', 401);
    const stitchMode = req.body?.stitchMode ?? 'auto';
    if (!['auto', 'panorama', 'scans'].includes(stitchMode)) fail('INVALID_STITCH_MODE');
    const maxDimension = req.body?.maxDimension === undefined ? 6000 : Number(req.body.maxDimension);
    if (!Number.isInteger(maxDimension) || maxDimension < 800 || maxDimension > 10000) fail('INVALID_DIMENSION');
    const detectBolts = Boolean(req.body?.detectBolts);
    const confidence = req.body?.confidence === undefined ? 0.25 : Number(req.body.confidence);
    if (!Number.isFinite(confidence) || confidence < 0.05 || confidence > 1) fail('INVALID_THRESHOLD');
    const job = { id: 'photo-' + crypto.randomUUID(), owner: req.userId,
      options: { mode: 'stitch', stitchMode, maxDimension, ...(detectBolts ? { detectBolts: true, confidence } : {}) },
      startStep: 'photo', phase: 'detection', status: 'uploading', stage: 'uploading', progress: 0,
      createdAt: new Date().toISOString() };
    await fs.mkdir(inputsDir(job.id), { recursive: true, mode: 0o700 });
    await save(job);
    res.status(201).json(describe(job));
  });
  router.put('/photos/stitch/:id/files/:index', express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '50mb', inflate: false }), async (req, res) => {
    const job = await owned(req);
    if (job.options?.mode !== 'stitch' || job.status !== 'uploading') fail('JOB_NOT_EDITABLE', 409);
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0 || index >= 20) fail('INVALID_PHOTO_INDEX');
    if (!Buffer.isBuffer(req.body) || !req.body.length) fail('INVALID_PHOTO');
    const target = path.join(inputsDir(job.id), String(index).padStart(3, '0') + '.img');
    await fs.writeFile(target, req.body, { mode: 0o600 });
    res.sendStatus(204);
  });
  router.post('/photos/stitch/:id/start', async (req, res) => {
    const job = await owned(req);
    if (job.options?.mode !== 'stitch' || job.status !== 'uploading') fail('JOB_NOT_EDITABLE', 409);
    const files = (await fs.readdir(inputsDir(job.id)).catch(() => [])).filter(f => f.endsWith('.img'));
    if (files.length < 2) fail('TOO_FEW_PHOTOS');
    const queued = { ...job, status: 'queued', stage: 'queued', progress: 0 };
    await admit(queued);
    res.status(202).json(describe(queued));
  });
  router.get('/photos/:id/image', async (req, res) => {
    const job = await owned(req);
    if (job.options?.mode !== 'stitch' || job.status !== 'completed') fail('RESULT_NOT_READY', 409);
    const file = stitchedPath(job.id);
    await fs.access(file).catch(() => fail('RESULT_NOT_FOUND', 404));
    res.type('image/jpeg');
    res.sendFile(path.resolve(file));
  });
  router.get('/photos/:id', async (req, res) => {
    const job = await owned(req);
    if (['failed', 'cancelled'].includes(job.status)) await cleanInputs(job.id);
    res.json(describe(job));
  });
  router.post('/photos/:id/cancel', async (req, res) => {
    const job = await owned(req);
    if (['queued', 'processing'].includes(job.status) && !job.cancelRequested) {
      await prefect.state(job.flowRunId, job.status === 'queued' ? 'CANCELLED' : 'CANCELLING');
      await cleanInputs(job.id);
    }
    res.json(describe(await owned(req)));
  });
  router.delete('/photos/:id', async (req, res) => {
    const job = await owned(req);
    if (['queued', 'processing'].includes(job.status)) fail('JOB_IN_USE', 409);
    await remove(job.id);
    res.sendStatus(204);
  });
  router.post('/worker/:id/photo/image', express.raw({ type: 'image/jpeg', limit: '50mb', inflate: false }), async (req, res) => {
    const job = await readPhoto(req.params.id);
    requireRun(req, job);
    if (job.options?.mode !== 'stitch') fail('INVALID_RESULT');
    const width = Number(req.headers['x-image-width']);
    const height = Number(req.headers['x-image-height']);
    const count = Number(req.headers['x-image-count']);
    if (!Buffer.isBuffer(req.body) || !req.body.length ||
        !Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0 ||
        !Number.isInteger(count) || count < 2) fail('INVALID_RESULT');
    await fs.writeFile(stitchedPath(job.id), req.body, { mode: 0o600 });
    if (req.headers['x-finalize'] !== 'false') {
      await cleanInputs(job.id);
      await save({ ...job, result: { width, height, count }, status: 'completed', progress: 100, stage: 'completed' });
    }
    res.sendStatus(204);
  });
  router.post('/worker/:id/photo', express.json({ limit: '4mb' }), async (req, res) => {
    const job = await readPhoto(req.params.id);
    requireRun(req, job);
    const validGuide = g => !g || (Number.isInteger(g.width) && Number.isInteger(g.height) && typeof g.data === 'string');
    const validBody = job.options.mode === 'structures'
      ? Array.isArray(req.body?.lines) && validGuide(req.body?.guide)
      : job.options.mode === 'stitch'
        ? Number.isInteger(req.body?.count) && req.body.count >= 2 && Array.isArray(req.body?.detections)
        : Array.isArray(job.options.points ? req.body?.outline : req.body?.detections);
    if (!Number.isInteger(req.body?.width) || !Number.isInteger(req.body?.height) || !validBody) fail('INVALID_RESULT');
    await cleanInputs(job.id);
    await save({ ...job, result: req.body, status: 'completed', progress: 100, stage: 'completed' });
    res.sendStatus(204);
  });
}
