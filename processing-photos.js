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
  router.get('/photos/:id', async (req, res) => {
    const job = await owned(req);
    if (['failed', 'cancelled'].includes(job.status)) await fs.rm(input(job.id), { force: true });
    res.json(describe(job));
  });
  router.post('/photos/:id/cancel', async (req, res) => {
    const job = await owned(req);
    if (['queued', 'processing'].includes(job.status) && !job.cancelRequested) {
      await prefect.state(job.flowRunId, job.status === 'queued' ? 'CANCELLED' : 'CANCELLING');
      await fs.rm(input(job.id), { force: true });
    }
    res.json(describe(await owned(req)));
  });
  router.delete('/photos/:id', async (req, res) => {
    const job = await owned(req);
    if (['queued', 'processing'].includes(job.status)) fail('JOB_IN_USE', 409);
    await remove(job.id);
    res.sendStatus(204);
  });
  router.post('/worker/:id/photo', express.json({ limit: '4mb' }), async (req, res) => {
    const job = await readPhoto(req.params.id);
    requireRun(req, job);
    const validGuide = g => !g || (Number.isInteger(g.width) && Number.isInteger(g.height) && typeof g.data === 'string');
    const validBody = job.options.mode === 'structures'
      ? Array.isArray(req.body?.lines) && validGuide(req.body?.guide)
      : Array.isArray(job.options.points ? req.body?.outline : req.body?.detections);
    if (!Number.isInteger(req.body?.width) || !Number.isInteger(req.body?.height) || !validBody) fail('INVALID_RESULT');
    await fs.rm(input(job.id), { force: true });
    await save({ ...job, result: req.body, status: 'completed', progress: 100, stage: 'completed' });
    res.sendStatus(204);
  });
}
