"""Post-alignment leveling and single-source GPS georeferencing for Z-up scenes."""
from __future__ import annotations

import logging
import math
from pathlib import Path

import cv2
import numpy as np

from .gps_exif import read_gps_exif

logger = logging.getLogger("felslager-worker")

_WGS84_A = 6378137.0
_WGS84_E2 = 0.006694379990141316
_MIN_GPS_CAMERAS = 6
_MIN_GPS_SPAN_METERS = 5.0


def level_rotation_to_z_up(scene: dict) -> np.ndarray | None:
    """Estimate minimal rotation aligning the camera horizon plane normal to +Z."""
    shots = scene.get("shots", {})
    cameras = scene.get("cameras", {})
    if len(shots) < 5:
        return None
    landscape_r0, all_r0 = [], []
    landscape_up, all_up = [], []
    for shot in shots.values():
        cam = cameras.get(shot["camera"], {})
        R, _ = cv2.Rodrigues(np.asarray(shot["rotation"], dtype=float))
        r0 = R[0]
        cam_up = -R[1]
        all_r0.append(r0)
        all_up.append(cam_up)
        if cam.get("width", 0) >= cam.get("height", 0):
            landscape_r0.append(r0)
            landscape_up.append(cam_up)
    r0s = np.asarray(landscape_r0 if len(landscape_r0) >= 5 else all_r0, dtype=float)
    ups = np.asarray(landscape_up if len(landscape_r0) >= 5 else all_up, dtype=float)
    cov = r0s.T @ r0s
    evals, evecs = np.linalg.eigh(cov)
    # Require clear yaw spread in the horizontal plane before leveling.
    if evals[1] <= 0.05 * len(r0s) or evals[1] <= 4.0 * max(float(evals[0]), 1e-12):
        return None
    up = evecs[:, 0]
    if float(up @ ups.mean(axis=0)) < 0:
        up = -up
    up = up / np.linalg.norm(up)
    target = np.array([0.0, 0.0, 1.0])
    cos_a = float(np.clip(up @ target, -1.0, 1.0))
    if cos_a > 0.9998:
        return None
    axis = np.cross(up, target)
    sin_a = float(np.linalg.norm(axis))
    if sin_a < 1e-9:
        rot, _ = cv2.Rodrigues(np.array([math.pi, 0.0, 0.0]))
        return rot
    rot, _ = cv2.Rodrigues((axis / sin_a) * math.atan2(sin_a, cos_a))
    return rot


def apply_scene_similarity(
    scene: dict,
    rotation: np.ndarray,
    scale: float = 1.0,
    translation: np.ndarray | None = None,
) -> None:
    """Apply X' = scale * rotation @ X + translation to all shots in `scene`."""
    t_world = np.zeros(3, dtype=float) if translation is None else np.asarray(translation, dtype=float)
    rot_t = rotation.T
    for shot in scene.get("shots", {}).values():
        R, _ = cv2.Rodrigues(np.asarray(shot["rotation"], dtype=float))
        t = np.asarray(shot["translation"], dtype=float)
        R_new = R @ rot_t
        t_new = scale * t - R_new @ t_world
        shot["rotation"] = cv2.Rodrigues(R_new)[0].ravel().tolist()
        shot["translation"] = t_new.tolist()


def _collect_single_source_gps(
    images_dir: Path,
    names: dict[str, str],
    shots: dict[str, dict],
) -> tuple[str, list[tuple[str, str, float, float, float | None]]]:
    """Read GPS EXIF from aligned cameras, preferring DJI video frames exclusively."""
    video_gps: list[tuple[str, str, float, float, float | None]] = []
    photo_gps: list[tuple[str, str, float, float, float | None]] = []
    for rel_path, engine_name in names.items():
        if engine_name not in shots:
            continue
        image_path = images_dir / rel_path
        if not image_path.is_file():
            continue
        fix = read_gps_exif(image_path)
        if fix is None:
            continue
        lat, lon, abs_alt = fix
        entry = (engine_name, rel_path, lat, lon, abs_alt)
        if rel_path.startswith("videos/"):
            video_gps.append(entry)
        else:
            photo_gps.append(entry)
    if video_gps:
        return "videos", video_gps
    return "photos", photo_gps


def _geodetic_to_local_enu(
    entries: list[tuple[str, str, float, float, float | None]],
) -> tuple[tuple[float, float, float], np.ndarray, np.ndarray]:
    """Convert geodetic coordinates to local tangent-plane ENU meters around their mean."""
    lats = np.array([e[2] for e in entries], dtype=float)
    lons = np.array([e[3] for e in entries], dtype=float)
    valid_alts = [e[4] for e in entries if e[4] is not None]
    lat0 = float(np.mean(lats))
    lon0 = float(np.mean(lons))
    alt0 = float(np.mean(valid_alts)) if valid_alts else 0.0

    lat_rad = math.radians(lat0)
    sin_lat = math.sin(lat_rad)
    denom = 1.0 - _WGS84_E2 * sin_lat * sin_lat
    n_radius = _WGS84_A / math.sqrt(denom)
    m_radius = _WGS84_A * (1.0 - _WGS84_E2) / (denom ** 1.5)

    east = np.radians(lons - lon0) * n_radius * math.cos(lat_rad)
    north = np.radians(lats - lat0) * m_radius
    has_alt = np.array([e[4] is not None for e in entries], dtype=bool)
    up = np.array([(e[4] - alt0) if e[4] is not None else 0.0 for e in entries], dtype=float)
    return (lat0, lon0, alt0), np.column_stack([east, north, up]), has_alt


def _fit_horizontal_similarity(
    centers: np.ndarray,
    enu: np.ndarray,
    has_alt: np.ndarray,
) -> tuple[float, np.ndarray, np.ndarray, float] | None:
    """Fit 2D horizontal Umeyama similarity (scale, yaw around +Z, translation)."""
    if len(centers) < _MIN_GPS_CAMERAS:
        return None
    gps_span = float(np.linalg.norm(np.ptp(enu[:, :2], axis=0)))
    if gps_span < _MIN_GPS_SPAN_METERS:
        return None

    src_xy = centers[:, :2]
    dst_xy = enu[:, :2]
    src_mean = src_xy.mean(axis=0)
    dst_mean = dst_xy.mean(axis=0)
    src_c = src_xy - src_mean
    dst_c = dst_xy - dst_mean

    var_src = float(np.sum(src_c * src_c) / len(src_c))
    if var_src <= 1e-9:
        return None

    cov = (dst_c.T @ src_c) / len(src_c)
    u, singular_values, vt = np.linalg.svd(cov)
    sign = 1.0 if np.linalg.det(u @ vt) >= 0 else -1.0
    d = np.diag([1.0, sign])
    r2 = u @ d @ vt
    scale = float(np.sum(singular_values * np.diag(d)) / var_src)
    if not math.isfinite(scale) or scale <= 0.0:
        return None

    t_xy = dst_mean - scale * (r2 @ src_mean)
    pred_xy = scale * (src_xy @ r2.T) + t_xy
    residuals = np.linalg.norm(pred_xy - dst_xy, axis=1)
    median_err = float(np.median(residuals))
    if median_err > max(15.0, 0.35 * gps_span):
        logger.warning(
            "Skipping GPS georeferencing: median horizontal residual %.2fm exceeds threshold (span %.1fm)",
            median_err, gps_span,
        )
        return None

    if np.any(has_alt):
        tz = float(np.mean(enu[has_alt, 2] - scale * centers[has_alt, 2]))
    else:
        tz = float(-scale * np.mean(centers[:, 2]))

    r_yaw = np.eye(3, dtype=float)
    r_yaw[:2, :2] = r2
    translation = np.array([t_xy[0], t_xy[1], tz], dtype=float)
    return scale, r_yaw, translation, median_err


def georeference_scene(
    scene: dict,
    images_dir: Path,
    names: dict[str, str],
) -> tuple[np.ndarray | None, list[dict]]:
    """Level `scene` to +Z up and, when single-source GPS is available, align to ENU meters.

    Mutates `scene["shots"]` in place and returns `(matrix_4x4, gps_records)`.
    `matrix_4x4` is the exact similarity transform to apply to the mesh (or None if identity).
    """
    rotation = level_rotation_to_z_up(scene)
    if rotation is None:
        rotation = np.eye(3, dtype=float)
        leveled = False
    else:
        leveled = True

    shots = scene.get("shots", {})
    source_kind, gps_entries = _collect_single_source_gps(images_dir, names, shots)
    if not gps_entries:
        if not leveled:
            return None, []
        apply_scene_similarity(scene, rotation)
        matrix = np.eye(4, dtype=float)
        matrix[:3, :3] = rotation
        return matrix, []

    (lat0, lon0, alt0), enu, has_alt = _geodetic_to_local_enu(gps_entries)
    gps_records = [
        {"latitude": lat0, "longitude": lon0, "abs_alt": alt0, "rel_alt": 0.0},
        *[
            {
                "latitude": lat,
                "longitude": lon,
                "abs_alt": alt if alt is not None else 0.0,
                "rel_alt": 0.0,
                "img": rel_path,
            }
            for _, rel_path, lat, lon, alt in gps_entries
        ],
    ]

    # Compute leveled camera centers for the matched single-source GPS images.
    centers = []
    for engine_name, *_ in gps_entries:
        shot = shots[engine_name]
        R, _ = cv2.Rodrigues(np.asarray(shot["rotation"], dtype=float))
        t = np.asarray(shot["translation"], dtype=float)
        center = -R.T @ t
        centers.append(rotation @ center)
    centers_arr = np.asarray(centers, dtype=float)

    fit = _fit_horizontal_similarity(centers_arr, enu, has_alt)
    if fit is None:
        if not leveled:
            return None, gps_records
        apply_scene_similarity(scene, rotation)
        matrix = np.eye(4, dtype=float)
        matrix[:3, :3] = rotation
        return matrix, gps_records

    scale, r_yaw, translation, median_err = fit
    total_rotation = r_yaw @ rotation
    apply_scene_similarity(scene, total_rotation, scale=scale, translation=translation)
    matrix = np.eye(4, dtype=float)
    matrix[:3, :3] = scale * total_rotation
    matrix[:3, 3] = translation
    logger.info(
        "Georeferenced scene using %d %s GPS fixes (scale=%.4f, median_err=%.2fm, origin=%.6f,%.6f,%.1fm)",
        len(gps_entries), source_kind, scale, median_err, lat0, lon0, alt0,
    )
    return matrix, gps_records
