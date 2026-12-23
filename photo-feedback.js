import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { atomicJSON, fail, privateRoot } from './storage-utils.js';

const ALLOWED_TYPES = new Map([
  ['image/jpeg', { ext: 'jpg', format: 'jpeg' }],
  ['image/png', { ext: 'png', format: 'png' }],
  ['image/webp', { ext: 'webp', format: 'webp' }]
]);
const VALID_OUTCOMES = new Set(['accepted', 'corrected', 'rejected']);
const VALID_ORIGINAL_CLASSES = new Set(['bolt', 'anchor', 'belay']);
const VALID_FINAL_CLASSES = new Set(['bolt', 'belay']);
const MAX_ITEMS = 500;

function validBbox(bbox, width, height) {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) return false;
  const [x1, y1, x2, y2] = bbox;
  return x1 >= 0 && y1 >= 0 && x2 > x1 && y2 > y1 && x2 <= width && y2 <= height;
}

export function validatePhotoFeedbackMetadata(raw) {
  if (!raw || typeof raw !== 'object') fail('INVALID_FEEDBACK_METADATA');
  if (raw.version !== 1) fail('INVALID_FEEDBACK_VERSION');
  if (raw.license !== 'CC0-1.0') fail('INVALID_FEEDBACK_LICENSE');
  const { imageWidth, imageHeight, sourceKind, detectionOptions, items } = raw;
  if (!Number.isInteger(imageWidth) || imageWidth <= 0 || !Number.isInteger(imageHeight) || imageHeight <= 0) {
    fail('INVALID_IMAGE_DIMENSIONS');
  }
  if (!['photo', 'gap'].includes(sourceKind)) fail('INVALID_SOURCE_KIND');
  if (
    !detectionOptions ||
    typeof detectionOptions !== 'object' ||
    !Number.isFinite(detectionOptions.confidence) ||
    !Number.isFinite(detectionOptions.iou) ||
    typeof detectionOptions.multiScale !== 'boolean'
  ) {
    fail('INVALID_DETECTION_OPTIONS');
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) {
    fail('INVALID_FEEDBACK_ITEMS');
  }
  const normalizedItems = items.map((item) => {
    if (!item || typeof item !== 'object') fail('INVALID_FEEDBACK_ITEMS');
    if (!VALID_OUTCOMES.has(item.outcome)) fail('INVALID_FEEDBACK_ITEMS');
    if (!VALID_ORIGINAL_CLASSES.has(item.originalClass)) fail('INVALID_FEEDBACK_ITEMS');
    if (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) {
      fail('INVALID_FEEDBACK_ITEMS');
    }
    if (!validBbox(item.originalBbox, imageWidth, imageHeight)) fail('INVALID_FEEDBACK_ITEMS');
    if (typeof item.moved !== 'boolean' || typeof item.reclassified !== 'boolean') {
      fail('INVALID_FEEDBACK_ITEMS');
    }
    if (item.outcome === 'rejected') {
      if (item.finalClass !== null || item.finalBbox !== null) fail('INVALID_FEEDBACK_ITEMS');
    } else {
      if (!VALID_FINAL_CLASSES.has(item.finalClass)) fail('INVALID_FEEDBACK_ITEMS');
      if (!validBbox(item.finalBbox, imageWidth, imageHeight)) fail('INVALID_FEEDBACK_ITEMS');
    }
    return {
      outcome: item.outcome,
      originalClass: item.originalClass,
      finalClass: item.finalClass,
      confidence: item.confidence,
      originalBbox: item.originalBbox,
      finalBbox: item.finalBbox,
      moved: item.moved,
      reclassified: item.reclassified
    };
  });

  return {
    version: 1,
    license: 'CC0-1.0',
    imageWidth,
    imageHeight,
    sourceKind,
    detectionOptions: {
      confidence: detectionOptions.confidence,
      iou: detectionOptions.iou,
      multiScale: detectionOptions.multiScale
    },
    items: normalizedItems
  };
}

export function registerPhotoFeedback(router, config) {
  const root = privateRoot(config, 'feedbackDir', 'feedback');
  const imagesDir = path.join(root, '2d', 'images');
  const eventsDir = path.join(root, '2d', 'events');

  router.post(
    '/photos/feedback',
    express.raw({ type: 'multipart/form-data', limit: '55mb', inflate: false }),
    async (req, res) => {
      if (!req.userId) fail('AUTH_REQUIRED', 401);
      if (!Buffer.isBuffer(req.body) || !req.body.length) fail('INVALID_FEEDBACK_PAYLOAD');

      let form;
      try {
        form = await new Response(req.body, {
          headers: { 'content-type': req.headers['content-type'] || '' }
        }).formData();
      } catch {
        fail('INVALID_MULTIPART');
      }

      const rawMeta = form.get('metadata');
      const imagePart = form.get('image');
      if (typeof rawMeta !== 'string' || !imagePart || typeof imagePart.arrayBuffer !== 'function') {
        fail('INVALID_FEEDBACK_PAYLOAD');
      }

      let parsedMeta;
      try {
        parsedMeta = JSON.parse(rawMeta);
      } catch {
        fail('INVALID_FEEDBACK_METADATA');
      }
      const metadata = validatePhotoFeedbackMetadata(parsedMeta);

      const typeInfo = ALLOWED_TYPES.get(imagePart.type);
      if (!typeInfo) fail('UNSUPPORTED_IMAGE_TYPE', 415);

      const rawBytes = Buffer.from(await imagePart.arrayBuffer());
      if (!rawBytes.length) fail('INVALID_PHOTO');

      let sanitizedBytes;
      try {
        // Strip EXIF GPS/camera metadata while normalizing orientation upright.
        sanitizedBytes = await sharp(rawBytes)
          .rotate()
          .toFormat(typeInfo.format, typeInfo.format === 'png' ? {} : { quality: 92 })
          .toBuffer();
      } catch {
        fail('INVALID_PHOTO');
      }

      const imageSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
      const id = crypto.randomUUID();
      const imageFile = path.join(imagesDir, `${imageSha256}.${typeInfo.ext}`);
      const eventFolder = path.join(eventsDir, imageSha256);

      await fs.mkdir(imagesDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(eventFolder, { recursive: true, mode: 0o700 });

      try {
        await fs.writeFile(imageFile, sanitizedBytes, { mode: 0o600, flag: 'wx' });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }

      const record = {
        id,
        submittedBy: req.userId,
        createdAt: new Date().toISOString(),
        imageSha256,
        imageFile: `2d/images/${imageSha256}.${typeInfo.ext}`,
        ...metadata
      };
      await atomicJSON(path.join(eventFolder, `${id}.json`), record);

      res.status(201).json({ id, imageSha256, count: metadata.items.length });
    }
  );
}
