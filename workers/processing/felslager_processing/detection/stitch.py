"""Multi-photo sector stitching using OpenCV Stitcher, with optional full-resolution bolt projection."""
from pathlib import Path

import cv2 as cv
import numpy as np

from .domain.detection import Detection
from .inference.tiled_inference import merge_detections_nms
from .photo import detect_photo, load_photo


def _load_bgr(path: Path, max_input_edge: int = 3200) -> np.ndarray:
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


def _extract_features(gray: np.ndarray, max_edge: int):
    h, w = gray.shape[:2]
    scale = min(1.0, max_edge / max(w, h))
    work = cv.resize(gray, (round(w * scale), round(h * scale)), interpolation=cv.INTER_AREA) if scale < 1.0 else gray
    sift = cv.SIFT_create(nfeatures=4000)
    kps, desc = sift.detectAndCompute(work, None)
    if desc is None or len(kps) < 10:
        return None, None, scale
    pts = np.array([kp.pt for kp in kps], dtype=np.float32) / scale
    return pts, desc, scale


def _match_source_to_pano(src_pts, src_desc, pano_pts, pano_desc):
    matcher = cv.BFMatcher(cv.NORM_L2)
    raw = matcher.knnMatch(src_desc, pano_desc, k=2)
    good = [m for pair in raw if len(pair) == 2 for m, n in [pair] if m.distance < 0.75 * n.distance]
    if len(good) < 10:
        return None, None, None
    s_pts = np.array([src_pts[m.queryIdx] for m in good], dtype=np.float32)
    p_pts = np.array([pano_pts[m.trainIdx] for m in good], dtype=np.float32)
    H, mask = cv.findHomography(s_pts, p_pts, cv.RANSAC, 6.0)
    if H is None or mask is None:
        return None, None, None
    inliers = mask.ravel().astype(bool)
    if int(inliers.sum()) < 10:
        return None, None, None
    return H, s_pts[inliers], p_pts[inliers]


def _project_box(bbox, H, inlier_src, inlier_dst, local_radius: float, pano_w: int, pano_h: int):
    x1, y1, x2, y2 = bbox
    cx, cy = (x1 + x2) * 0.5, (y1 + y2) * 0.5
    corners = np.array([[[x1, y1]], [[x2, y1]], [[x2, y2]], [[x1, y2]]], dtype=np.float32)
    global_proj = cv.perspectiveTransform(corners, H).reshape(-1, 2)

    # Refine with local affine fit on nearby inliers when available to absorb cylindrical warp curvature.
    dists = np.hypot(inlier_src[:, 0] - cx, inlier_src[:, 1] - cy)
    near = dists <= local_radius
    proj = global_proj
    if int(near.sum()) >= 8:
        M, _ = cv.estimateAffine2D(inlier_src[near], inlier_dst[near], method=cv.RANSAC, ransacReprojThreshold=4.0)
        if M is not None:
            det = float(M[0, 0] * M[1, 1] - M[0, 1] * M[1, 0])
            if det > 1e-4:
                local_proj = cv.transform(corners, M).reshape(-1, 2)
                center_shift = float(np.hypot(*(local_proj.mean(axis=0) - global_proj.mean(axis=0))))
                if center_shift <= 35.0:
                    proj = local_proj

    px1 = float(np.clip(proj[:, 0].min(), 0, pano_w))
    py1 = float(np.clip(proj[:, 1].min(), 0, pano_h))
    px2 = float(np.clip(proj[:, 0].max(), 0, pano_w))
    py2 = float(np.clip(proj[:, 1].max(), 0, pano_h))
    if px2 - px1 < 2.0 or py2 - py1 < 2.0:
        return None
    return np.array([px1, py1, px2, py2], dtype=np.float32)


def project_detections_to_panorama(
    paths: list[Path],
    pano_bgr: np.ndarray,
    confidence: float = 0.25,
    iou: float = 0.5,
    progress=None,
) -> list[dict]:
    """Run bolt detection on full-resolution source photos and project hits onto the panorama."""
    pano_h, pano_w = pano_bgr.shape[:2]
    pano_gray = cv.cvtColor(pano_bgr, cv.COLOR_BGR2GRAY)
    pano_pts, pano_desc, _ = _extract_features(pano_gray, max_edge=2200)
    if pano_pts is None or pano_desc is None:
        return []

    projected: list[Detection] = []
    class_ids = {"bolt": 0, "anchor": 1, "belay": 2}
    for idx, p in enumerate(paths):
        raw = detect_photo(p, confidence=confidence, iou=iou, multi_scale=False)
        hits = raw.get("detections") or []
        if hits:
            src_gray = cv.cvtColor(np.asarray(load_photo(p)), cv.COLOR_RGB2GRAY)
            src_h, src_w = src_gray.shape[:2]
            src_pts, src_desc, _ = _extract_features(src_gray, max_edge=1400)
            if src_pts is not None and src_desc is not None:
                H, inlier_src, inlier_dst = _match_source_to_pano(src_pts, src_desc, pano_pts, pano_desc)
                if H is not None:
                    local_radius = 0.25 * max(src_w, src_h)
                    for hit in hits:
                        box = _project_box(hit["bbox"], H, inlier_src, inlier_dst, local_radius, pano_w, pano_h)
                        if box is not None:
                            cls = hit["class"]
                            projected.append(
                                Detection(
                                    bbox_xyxy=box,
                                    class_id=class_ids.get(cls, 0),
                                    class_name=cls,
                                    confidence=float(hit["confidence"]),
                                )
                            )
        if progress:
            progress(60 + round(35 * (idx + 1) / len(paths)))

    merged = merge_detections_nms(projected, iou_threshold=0.45)
    return [
        {"bbox": hit.bbox_xyxy.tolist(), "class": hit.class_name, "confidence": hit.confidence}
        for hit in merged
    ]


def _compose_panorama(
    input_dir: Path,
    stitch_mode: str = "auto",
    max_dimension: int = 6000,
    progress=None,
    progress_end: int = 90,
) -> tuple[np.ndarray, list[Path]]:
    paths = sorted(p for p in input_dir.iterdir() if p.is_file() and p.suffix == ".img")
    if len(paths) < 2:
        raise ValueError("At least two photos are required for stitching")

    # Keep higher per-photo resolution so small climbing hardware remains crisp.
    per_photo_max = 3200 if len(paths) <= 6 else (2400 if len(paths) <= 12 else 2000)
    images = []
    for idx, p in enumerate(paths):
        images.append(_load_bgr(p, max_input_edge=per_photo_max))
        if progress:
            progress(round((progress_end * 0.35) * (idx + 1) / len(paths)))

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
            progress(round(progress_end * (0.4 + 0.55 * (idx + 1) / len(modes))))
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
    return pano, paths


def stitch_photos(
    input_dir: Path,
    stitch_mode: str = "auto",
    max_dimension: int = 6000,
    progress=None,
) -> tuple[bytes, int, int, int]:
    """Stitch overlapping upright sector photos into one high-resolution JPEG image."""
    pano, paths = _compose_panorama(input_dir, stitch_mode, max_dimension, progress=progress, progress_end=90)
    h, w = pano.shape[:2]
    ok, encoded = cv.imencode(".jpg", pano, [cv.IMWRITE_JPEG_QUALITY, 95])
    if not ok:
        raise ValueError("Failed to encode stitched JPEG")
    if progress:
        progress(95)
    return encoded.tobytes(), int(w), int(h), len(paths)


def stitch_photos_with_detections(
    input_dir: Path,
    stitch_mode: str = "auto",
    max_dimension: int = 6000,
    confidence: float = 0.25,
    progress=None,
) -> tuple[bytes, int, int, int, list[dict]]:
    """Stitch sector photos and project full-resolution bolt detections onto the panorama."""
    pano, paths = _compose_panorama(input_dir, stitch_mode, max_dimension, progress=progress, progress_end=55)
    detections = project_detections_to_panorama(paths, pano, confidence=confidence, progress=progress)
    h, w = pano.shape[:2]
    ok, encoded = cv.imencode(".jpg", pano, [cv.IMWRITE_JPEG_QUALITY, 95])
    if not ok:
        raise ValueError("Failed to encode stitched JPEG")
    if progress:
        progress(98)
    return encoded.tobytes(), int(w), int(h), len(paths), detections
