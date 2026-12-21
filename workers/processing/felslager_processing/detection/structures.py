"""Large structural outline proposals and 2-click trace guidance from relative depth."""
import base64
from itertools import islice
import os
from pathlib import Path
import threading

import cv2 as cv
import numpy as np

from .photo import load_photo

_SESSION_LOCK = threading.Lock()
_SESSION_CACHE: dict[str, object] = {}


def _get_session(model_path: Path):
    import onnxruntime as ort

    key = str(model_path.resolve())
    with _SESSION_LOCK:
        session = _SESSION_CACHE.get(key)
        if session is None:
            opt = ort.SessionOptions()
            opt.intra_op_num_threads = 4
            session = ort.InferenceSession(key, opt, providers=["CPUExecutionProvider"])
            _SESSION_CACHE[key] = session
        return session


def _predict_depth(session, view: np.ndarray) -> np.ndarray:
    h, w = view.shape[:2]
    scale = min(518 / min(h, w), 980 / max(h, w))
    size = tuple(max(14, round(n * scale / 14) * 14) for n in (w, h))
    rgb = cv.resize(view, size, interpolation=cv.INTER_CUBIC)[:, :, ::-1] / 255.0
    x = ((rgb - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]).astype(np.float32)
    result = session.run(
        None, {session.get_inputs()[0].name: x.transpose(2, 0, 1)[None]}
    )[0].squeeze()
    return cv.resize(result.astype(np.float32), (w, h), interpolation=cv.INTER_LINEAR)


def blur(z: np.ndarray, sigma: float) -> np.ndarray:
    pad = round(4 * sigma)
    extended = np.pad(z, pad, mode="reflect", reflect_type="odd")
    return cv.GaussianBlur(extended, (0, 0), sigma)[pad:-pad, pad:-pad]


def slopes(z: np.ndarray):
    return [cv.Sobel(z, cv.CV_32F, i, 1 - i, scale=0.125) for i in (1, 0)]


def responses(z: np.ndarray, sigma: float):
    # Subtract the broad slope so a steep planar wall has zero response.
    # Project onto the fine gradient direction and clamp to zero so negative
    # side-lobes cannot create parallel echoes.
    x, y = slopes(blur(z, sigma))
    u, v = slopes(blur(z, sigma * 3))
    dx, dy = x - u, y - v
    grad_mag = np.maximum(cv.magnitude(x, y), 1e-8)
    gx, gy = x / grad_mag, y / grad_mag
    excess = np.maximum(0.0, dx * gx + dy * gy)
    yield excess * sigma, gx, gy

    # Principal curvature ridges recover gradual corners and bends.
    xx, xy = slopes(x)
    _, yy = slopes(y)
    angle = 0.5 * np.arctan2(2 * xy, xx - yy)
    angle[xx + yy < 0] += np.pi / 2
    strength = cv.magnitude(xx - yy, 2 * xy) * sigma**2 * 1.25
    yield strength, np.cos(angle), np.sin(angle)


def vegetation_mask(view: np.ndarray, depth: np.ndarray | None = None) -> np.ndarray:
    """Mask greenery and thin foreground twigs while preserving rock-vs-sky outlines."""
    b, g, r = cv.split(view.astype(np.float32))
    green = (2 * g - r - b > 20) & (g > r * 0.94) & (g > b * 1.06)
    hsv = cv.cvtColor(view, cv.COLOR_BGR2HSV)
    foliage = (
        (hsv[:, :, 0] >= 22)
        & (hsv[:, :, 0] <= 92)
        & (hsv[:, :, 1] > 48)
        & (hsv[:, :, 2] > 25)
    )
    mask = cv.GaussianBlur((green | foliage).astype(np.float32), (0, 0), 5) > 0.22
    if depth is not None:
        h, w = view.shape[:2]
        scale = 600 / max(w, h)
        z = cv.resize(
            depth.astype(np.float32), None, fx=scale, fy=scale, interpolation=cv.INTER_AREA
        )
        lo, hi = np.percentile(z, [1, 99])
        span = max(hi - lo, float(z.max() - lo))
        if span > 1e-6:
            z = ((z - lo) / span).astype(np.float32)
            kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (19, 19))
            tophat = z - cv.morphologyEx(z, cv.MORPH_OPEN, kernel)
            twigs = tophat > 0.14
            twigs = cv.dilate(
                twigs.astype(np.uint8),
                cv.getStructuringElement(cv.MORPH_ELLIPSE, (11, 11)),
            ).astype(bool)
            twigs_full = cv.resize(
                twigs.astype(np.uint8), (w, h), interpolation=cv.INTER_NEAREST
            ).astype(bool)
            mask |= twigs_full
    return mask


def _normalize_depth(depth: np.ndarray) -> np.ndarray | None:
    h, w = depth.shape
    scale = 600 / max(w, h)
    z = cv.resize(
        depth.astype(np.float32), None, fx=scale, fy=scale, interpolation=cv.INTER_AREA
    )
    lo, hi = np.percentile(z, [1, 99])
    if hi - lo < 1e-6:
        return None
    return ((z - lo) / (hi - lo)).astype(np.float32)


def _tracks(response, nx, ny, sigma, exclude=None):
    h, w = response.shape
    y, x = np.indices((h, w), np.float32)

    def sample(k):
        return cv.remap(response, x + k * nx, y + k * ny, cv.INTER_LINEAR)

    peak = (response >= sample(1.5)) & (response > sample(-1.5))
    evidence = response / (0.0025 + cv.boxFilter(response, -1, (61, 61)))
    margin = round(3 * sigma)
    peak[:margin] = peak[-margin:] = False
    peak[:, :margin] = peak[:, -margin:] = False
    peak &= (evidence > 0.65) & (response > 0.0025)
    if exclude is not None:
        peak &= ~exclude
    ys, xs = np.where(peak)
    visited = np.zeros((h, w), np.uint8)
    seeds = np.argsort(-evidence[ys, xs])
    for i in seeds:
        a, b = int(xs[i]), int(ys[i])
        if visited[b, a] or evidence[b, a] < 1.05:
            continue

        def extend(sign):
            tx, ty = sign * float(ny[b, a]), -sign * float(nx[b, a])
            px, py = a, b
            points = []
            for _ in range(160):
                best = None
                for d in (4, 8):
                    for offset in (0, -1, 1, -2, 2, -3, 3):
                        q = round(px + tx * d - ty * offset)
                        r = round(py + ty * d + tx * offset)
                        if not (margin <= q < w - margin and margin <= r < h - margin):
                            continue
                        if exclude is not None and exclude[r, q]:
                            continue
                        dot = tx * ny[r, q] - ty * nx[r, q]
                        if abs(dot) < 0.76 or evidence[r, q] < 0.58:
                            continue
                        value = response[r, q] * (1 - 0.032 * offset**2) * abs(dot)
                        if best is None or value > best[0]:
                            best = (value, q, r, dot)
                    if best:
                        break
                if best is None:
                    break
                _, px, py, dot = best
                direction = 1 if dot >= 0 else -1
                tx = direction * float(ny[py, px])
                ty = -direction * float(nx[py, px])
                if points and len(points) > 5 and (px - a) ** 2 + (py - b) ** 2 < 25:
                    break
                points.append((px, py))
            return points

        path = np.array(extend(-1)[::-1] + [(a, b)] + extend(1), np.int32)
        cv.polylines(visited, [path], False, 1, 9)
        if len(path) < 15:
            continue
        span = np.linalg.norm(path[-1] - path[0])
        length = cv.arcLength(path, False)
        if span < 0.16 * max(h, w) or length > 1.45 * span:
            continue
        ix, iy = path.T
        if float(np.median(response[iy, ix])) < 0.0038:
            continue
        score = span**1.25 * (span / length) * np.mean(np.minimum(evidence[iy, ix], 3))
        yield score, path


def shapes(depth: np.ndarray, exclude: np.ndarray | None = None):
    h, w = depth.shape
    z = _normalize_depth(depth)
    if z is None:
        return
    excl = None
    if exclude is not None:
        excl = (
            cv.resize(
                exclude.astype(np.uint8), (z.shape[1], z.shape[0]), interpolation=cv.INTER_AREA
            )
            > 0
        )
    candidates = []
    for sigma in (4, 9):
        for response in responses(z, sigma):
            candidates.extend(_tracks(*response, sigma, exclude=excl))
    used = np.zeros_like(z, np.uint8)
    envelopes = []
    for _, path in sorted(candidates, key=lambda x: -x[0]):
        x, y = path.T
        if used[y, x].mean() > 0.24:
            continue
        if any(band[y, x].mean() > 0.78 for band in envelopes):
            continue
        band = np.zeros_like(used)
        cv.polylines(band, [path], False, 1, 94)
        envelopes.append(band)
        cv.polylines(used, [path], False, 1, 44)
        yield cv.approxPolyDP(path, 2.2, False)[:, 0, :] / [
            z.shape[1] / w,
            z.shape[0] / h,
        ]


def guidance_map(
    depth: np.ndarray,
    view: np.ndarray | None = None,
    exclude: np.ndarray | None = None,
    long_edge: int = 220,
) -> np.ndarray:
    """Build a compact 0..255 ridge-strength map for interactive 2-click tracing."""
    z = _normalize_depth(depth)
    if z is None:
        h, w = depth.shape
        scale = long_edge / max(w, h)
        return np.zeros((max(1, round(h * scale)), max(1, round(w * scale))), np.uint8)
    acc = np.zeros_like(z, np.float32)
    for sigma in (4, 9):
        for resp, _, _ in responses(z, sigma):
            p99 = float(np.percentile(resp, 99))
            if p99 > 1e-6:
                acc = np.maximum(acc, np.clip(resp / p99, 0.0, 1.0))
    if view is not None:
        gray = cv.cvtColor(view, cv.COLOR_BGR2GRAY)
        gray_s = cv.resize(gray, (z.shape[1], z.shape[0]), interpolation=cv.INTER_AREA)
        smooth = cv.GaussianBlur(gray_s.astype(np.float32), (0, 0), 1.4)
        gx, gy = slopes(smooth)
        gmag = cv.magnitude(gx, gy)
        gp99 = float(np.percentile(gmag, 99))
        if gp99 > 1e-6:
            acc = np.clip(0.72 * acc + 0.28 * np.clip(gmag / gp99, 0.0, 1.0), 0.0, 1.0)
    if exclude is not None:
        excl = (
            cv.resize(
                exclude.astype(np.uint8), (z.shape[1], z.shape[0]), interpolation=cv.INTER_AREA
            )
            > 0
        )
        acc[excl] *= 0.15
    zh, zw = z.shape
    scale = long_edge / max(zw, zh)
    small = cv.resize(
        acc, (max(1, round(zw * scale)), max(1, round(zh * scale))), interpolation=cv.INTER_AREA
    )
    return np.clip(small * 255.0, 0, 255).astype(np.uint8)


def detect_structures(path: Path, max_lines: int = 6) -> dict:
    """Detect large rock structure polylines and a trace guidance map in upright pixel space."""
    default_weights = Path(__file__).resolve().parents[2] / "models" / "depth_anything_v2_small.onnx"
    weights = Path(os.environ.get("DEPTH_MODEL_PATH") or default_weights)
    if not weights.is_file():
        raise FileNotFoundError(
            f"Configure DEPTH_MODEL_PATH with depth_anything_v2_small.onnx (checked {weights})"
        )
    original = cv.cvtColor(np.asarray(load_photo(path)), cv.COLOR_RGB2BGR)
    height, width = original.shape[:2]
    ratio = min(1.0, 1200 / max(width, height))
    view = (
        original
        if ratio == 1.0
        else cv.resize(
            original,
            (round(width * ratio), round(height * ratio)),
            interpolation=cv.INTER_AREA,
        )
    )
    vh, vw = view.shape[:2]
    session = _get_session(weights)
    raw_depth = _predict_depth(session, view)
    exclude = vegetation_mask(view, depth=raw_depth)
    sx, sy = width / vw, height / vh
    lines = [
        [[round(float(x * sx), 2), round(float(y * sy), 2)] for x, y in line]
        for line in islice(shapes(raw_depth, exclude=exclude), max_lines)
    ]
    guide = guidance_map(raw_depth, view=view, exclude=exclude, long_edge=220)
    return {
        "width": width,
        "height": height,
        "lines": lines,
        "guide": {
            "width": int(guide.shape[1]),
            "height": int(guide.shape[0]),
            "data": base64.b64encode(guide.tobytes()).decode("ascii"),
        },
    }
