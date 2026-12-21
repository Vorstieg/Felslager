"""Multi-photo sector stitching using OpenCV Stitcher."""
from pathlib import Path

import cv2 as cv
import numpy as np

from .photo import load_photo


def _load_bgr(path: Path, max_input_edge: int = 2000) -> np.ndarray:
    im = load_photo(path)
    w, h = im.size
    scale = min(1.0, max_input_edge / max(w, h))
    if scale < 1.0:
        im = im.resize((round(w * scale), round(h * scale)))
    return cv.cvtColor(np.asarray(im), cv.COLOR_RGB2BGR)


def _trim_empty_margins(img: np.ndarray) -> np.ndarray:
    gray = cv.cvtColor(img, cv.COLOR_BGR2GRAY)
    ys, xs = np.where(gray > 2)
    if not len(xs):
        return img
    return img[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]


def stitch_photos(
    input_dir: Path,
    stitch_mode: str = "auto",
    max_dimension: int = 4096,
    progress=None,
) -> tuple[bytes, int, int, int]:
    """Stitch overlapping upright sector photos into one JPEG image."""
    paths = sorted(p for p in input_dir.iterdir() if p.is_file() and p.suffix == ".img")
    if len(paths) < 2:
        raise ValueError("At least two photos are required for stitching")

    # Scale per-input resolution moderately when many photos are supplied so RAM stays bounded.
    per_photo_max = 2000 if len(paths) <= 8 else 1600
    images = []
    for idx, p in enumerate(paths):
        images.append(_load_bgr(p, max_input_edge=per_photo_max))
        if progress:
            progress(round(30 * (idx + 1) / len(paths)))

    modes = (
        [cv.Stitcher_PANORAMA, cv.Stitcher_SCANS]
        if stitch_mode == "auto"
        else [cv.Stitcher_PANORAMA if stitch_mode == "panorama" else cv.Stitcher_SCANS]
    )

    pano = None
    last_status = None
    for idx, mode in enumerate(modes):
        stitcher = cv.Stitcher_create(mode)
        status, result = stitcher.stitch(images)
        if progress:
            progress(35 + round(45 * (idx + 1) / len(modes)))
        if status == cv.Stitcher_OK and result is not None and result.size > 0:
            pano = result
            break
        last_status = status

    if pano is None:
        if last_status == cv.Stitcher_ERR_NEED_MORE_IMGS:
            raise ValueError("Not enough overlapping features between photos")
        raise ValueError(f"Could not stitch photos (OpenCV status {last_status})")

    pano = _trim_empty_margins(pano)
    h, w = pano.shape[:2]
    scale = min(1.0, max_dimension / max(w, h))
    if scale < 1.0:
        pano = cv.resize(
            pano, (round(w * scale), round(h * scale)), interpolation=cv.INTER_AREA
        )
        h, w = pano.shape[:2]

    ok, encoded = cv.imencode(".jpg", pano, [cv.IMWRITE_JPEG_QUALITY, 92])
    if not ok:
        raise ValueError("Failed to encode stitched JPEG")
    if progress:
        progress(95)
    return encoded.tobytes(), int(w), int(h), len(paths)
