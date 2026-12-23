import express from 'express';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fromNodeHeaders } from 'better-auth/node';
import { fail } from './storage-utils.js';

const VALID_STATUSES = new Set(['assigned', 'in_progress', 'done']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseCoordinates(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== 'number' ||
    typeof value[1] !== 'number' ||
    !Number.isFinite(value[0]) ||
    !Number.isFinite(value[1]) ||
    value[0] < -180 ||
    value[0] > 180 ||
    value[1] < -90 ||
    value[1] > 90
  ) {
    fail('INVALID_COORDINATES');
  }
  return [value[0], value[1]];
}

function parseEntryPath(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 500 || value.includes('..') || value.includes('\\')) {
    fail('INVALID_ENTRY_PATH');
  }
  return value.trim().replace(/^\/+|\/+$/g, '') || null;
}

function parseNotes(value) {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string' || value.length > 5000) fail('INVALID_NOTES');
  return value;
}

function parseStatus(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !VALID_STATUSES.has(value)) fail('INVALID_STATUS');
  return value;
}

function hydrateRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    entryPath: row.entryPath ?? null,
    coordinates:
      typeof row.lng === 'number' && typeof row.lat === 'number' ? [row.lng, row.lat] : null,
    assigneeId: row.assigneeId ?? null,
    assignee: row.assigneeId && row.assigneeEmail
      ? { id: row.assigneeId, name: row.assigneeName, email: row.assigneeEmail }
      : null,
    assignedById: row.assignedById ?? null,
    assignedBy: row.assignedById && row.assignedByEmail
      ? { id: row.assignedById, name: row.assignedByName, email: row.assignedByEmail }
      : null,
    status: row.status,
    notes: row.notes ?? '',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

const SELECT_HYDRATED = `
  SELECT
    sa.id, sa.title, sa.entryPath, sa.lng, sa.lat,
    sa.assigneeId, sa.assignedById, sa.status, sa.notes,
    sa.createdAt, sa.updatedAt,
    a.name AS assigneeName, a.email AS assigneeEmail,
    b.name AS assignedByName, b.email AS assignedByEmail
  FROM scan_assignment sa
  LEFT JOIN user a ON a.id = sa.assigneeId
  LEFT JOIN user b ON b.id = sa.assignedById
`;

export function createScanAssignmentsRouters(db, auth) {
  db.exec(
    fs.readFileSync(new URL('./migrations/002-scan-assignments.sql', import.meta.url), 'utf8')
  );

  const requireSession = async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
      returnHeaders: true
    });
    for (const cookie of session.headers.getSetCookie()) res.append('Set-Cookie', cookie);
    if (!session.response?.user?.id) return res.status(401).json({ code: 'AUTH_REQUIRED' });
    req.userId = session.response.user.id;
    next();
  };

  const userExists = db.prepare('SELECT id FROM user WHERE id = ?');
  const getById = db.prepare(`${SELECT_HYDRATED} WHERE sa.id = ?`);

  const scansRouter = express.Router();
  scansRouter.use(requireSession);

  scansRouter.get('/', (req, res) => {
    const clauses = [];
    const params = [];
    if (req.query.assigneeId !== undefined) {
      if (typeof req.query.assigneeId !== 'string' || !req.query.assigneeId.trim()) {
        fail('INVALID_ASSIGNEE');
      }
      clauses.push('sa.assigneeId = ?');
      params.push(req.query.assigneeId.trim());
    }
    if (req.query.status !== undefined) {
      const status = parseStatus(req.query.status);
      clauses.push('sa.status = ?');
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(`${SELECT_HYDRATED} ${where} ORDER BY sa.updatedAt DESC, sa.rowid DESC`)
      .all(...params);
    res.json(rows.map(hydrateRow));
  });

  scansRouter.post('/', express.json({ limit: '64kb' }), (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!title || title.length > 300) fail('TITLE_REQUIRED');
    const entryPath = parseEntryPath(req.body?.entryPath) ?? null;
    const coordinates = parseCoordinates(req.body?.coordinates) ?? null;
    const status = parseStatus(req.body?.status) ?? 'assigned';
    const notes = parseNotes(req.body?.notes) ?? '';
    let assigneeId = null;
    if (req.body?.assigneeId !== undefined && req.body.assigneeId !== null && req.body.assigneeId !== '') {
      if (typeof req.body.assigneeId !== 'string' || !userExists.get(req.body.assigneeId)) {
        fail('ASSIGNEE_NOT_FOUND', 400);
      }
      assigneeId = req.body.assigneeId;
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO scan_assignment (id, title, entryPath, lng, lat, assigneeId, assignedById, status, notes, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      title,
      entryPath,
      coordinates ? coordinates[0] : null,
      coordinates ? coordinates[1] : null,
      assigneeId,
      req.userId,
      status,
      notes,
      now,
      now
    );
    res.status(201).json(hydrateRow(getById.get(id)));
  });

  scansRouter.patch('/:id', express.json({ limit: '64kb' }), (req, res) => {
    if (!UUID_RE.test(req.params.id)) fail('ASSIGNMENT_NOT_FOUND', 404);
    const existing = getById.get(req.params.id);
    if (!existing) fail('ASSIGNMENT_NOT_FOUND', 404);

    let title = existing.title;
    if (req.body?.title !== undefined) {
      const next = typeof req.body.title === 'string' ? req.body.title.trim() : '';
      if (!next || next.length > 300) fail('TITLE_REQUIRED');
      title = next;
    }
    const entryPath =
      req.body?.entryPath !== undefined ? (parseEntryPath(req.body.entryPath) ?? null) : existing.entryPath;
    const coords =
      req.body?.coordinates !== undefined
        ? parseCoordinates(req.body.coordinates)
        : typeof existing.lng === 'number' && typeof existing.lat === 'number'
          ? [existing.lng, existing.lat]
          : null;
    const status = req.body?.status !== undefined ? parseStatus(req.body.status) : existing.status;
    const notes = req.body?.notes !== undefined ? parseNotes(req.body.notes) : existing.notes;
    let assigneeId = existing.assigneeId;
    if (req.body?.assigneeId !== undefined) {
      if (req.body.assigneeId === null || req.body.assigneeId === '') {
        assigneeId = null;
      } else if (typeof req.body.assigneeId !== 'string' || !userExists.get(req.body.assigneeId)) {
        fail('ASSIGNEE_NOT_FOUND', 400);
      } else {
        assigneeId = req.body.assigneeId;
      }
    }

    const updatedAt = new Date().toISOString();
    db.prepare(
      `UPDATE scan_assignment
       SET title = ?, entryPath = ?, lng = ?, lat = ?, assigneeId = ?, status = ?, notes = ?, updatedAt = ?
       WHERE id = ?`
    ).run(
      title,
      entryPath,
      coords ? coords[0] : null,
      coords ? coords[1] : null,
      assigneeId,
      status,
      notes,
      updatedAt,
      req.params.id
    );
    res.json(hydrateRow(getById.get(req.params.id)));
  });

  scansRouter.delete('/:id', (req, res) => {
    if (!UUID_RE.test(req.params.id)) fail('ASSIGNMENT_NOT_FOUND', 404);
    const result = db.prepare('DELETE FROM scan_assignment WHERE id = ?').run(req.params.id);
    if (!result.changes) fail('ASSIGNMENT_NOT_FOUND', 404);
    res.sendStatus(204);
  });

  scansRouter.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.status && error.status < 500) return res.status(error.status).json({ code: error.message });
    next(error);
  });

  const usersRouter = express.Router();
  usersRouter.use(requireSession);
  usersRouter.get('/', (_req, res) => {
    const users = db.prepare('SELECT id, name, email FROM user ORDER BY name ASC, email ASC').all();
    res.json(users);
  });

  return { scansRouter, usersRouter };
}
