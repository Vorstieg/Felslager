"""One prompted rock per editable outline. SAM 2.1 Tiny weights are supplied locally."""
import os
from pathlib import Path

import cv2
import numpy as np

from .photo import load_photo


def mask_outline(mask, seed):
    """Keep the exterior containing the first foreground click, omitting holes."""
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for contour in contours:
        if cv2.pointPolygonTest(contour, seed, False) < 0:
            continue
        epsilon = max(mask.shape) * 0.002
        polygon = cv2.approxPolyDP(contour, epsilon, True)
        while len(polygon) > 160:
            epsilon *= 1.5
            polygon = cv2.approxPolyDP(contour, epsilon, True)
        if len(polygon) >= 3 and cv2.contourArea(polygon) > 0:
            return polygon[:, 0].tolist()
    return []


def segment_photo(path: Path, points):
    from ultralytics import SAM

    weights = Path(os.environ.get("SAM_MODEL_PATH", "models/sam2.1_t.pt"))
    if not weights.is_file():
        raise FileNotFoundError("Configure SAM_MODEL_PATH with sam2.1_t.pt")
    image = load_photo(path)
    width, height = image.size
    # Bound postprocessing memory too. SAM's encoder operates at 1024px.
    image.thumbnail((1536, 1536))
    w, h = image.size
    coords = [(min(w - 1, x * w), min(h - 1, y * h)) for x, y, _ in points]
    labels = [p[2] for p in points]
    # Group clicks into one object. Keep mutable predictor state local to this job.
    result = SAM(str(weights)).predict(image, points=[coords], labels=[labels], verbose=False)[0]
    outline = []
    if result.masks is not None and len(result.masks):
        mask = result.masks.data[0].byte().cpu().numpy()
        vertices = mask_outline(mask, coords[labels.index(1)])
        outline = [[x * width / w, y * height / h] for x, y in vertices]
    return {"width": width, "height": height, "outline": outline}
