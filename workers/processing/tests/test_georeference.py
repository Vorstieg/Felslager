import copy
import math
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from felslager_processing.georeference import georeference_scene
from felslager_processing.gps_exif import inject_gps_exif, read_gps_exif
from felslager_processing.reconstruction import camera_ray, camera_records, project_pixels


def _make_jpeg(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (16, 16), (128, 128, 128)).save(path, format="JPEG")


def _enu_to_latlon(lat0: float, lon0: float, alt0: float, east: float, north: float, up: float) -> tuple[float, float, float]:
    a = 6378137.0
    e2 = 0.006694379990141316
    lat_rad = math.radians(lat0)
    sin_lat = math.sin(lat_rad)
    denom = 1.0 - e2 * sin_lat * sin_lat
    n_radius = a / math.sqrt(denom)
    m_radius = a * (1.0 - e2) / (denom ** 1.5)
    lat = lat0 + math.degrees(north / m_radius)
    lon = lon0 + math.degrees(east / (n_radius * math.cos(lat_rad)))
    return lat, lon, alt0 + up


def _build_synthetic_orbit(tmp_path: Path, *, with_phone_outliers: bool = False):
    """Create a tilted, scaled, rotated, translated RealityScan scene with DJI video GPS EXIF."""
    lat0, lon0, alt0 = 48.1912, 16.0854, 449.5
    radius_m = 12.0
    # Arbitrary unknown reconstruction-space transform: ENU = true_scale * R_true @ X_raw + t_true
    true_scale = 2.5
    yaw_true, _ = cv2.Rodrigues(np.array([0.0, 0.0, math.radians(53.0)]))
    tilt_true, _ = cv2.Rodrigues(np.array([math.radians(28.0), math.radians(-11.0), 0.0]))
    R_true = yaw_true @ tilt_true
    t_true = np.array([4.0, -7.0, 2.5])

    images_dir = tmp_path / "prepared"
    names = {}
    shots = {}
    true_enu_centers = {}

    for i, angle_deg in enumerate([0, 45, 90, 135, 180, 225, 270, 315]):
        ang = math.radians(angle_deg)
        # True ENU camera center on a 12 m radius circle, slight elevation variation
        enu_c = np.array([radius_m * math.cos(ang), radius_m * math.sin(ang), 1.5 * math.sin(2 * ang)])
        # Look inward toward origin (0, 0, -2) with level horizon
        fwd = np.array([-math.cos(ang), -math.sin(ang), -0.2])
        fwd /= np.linalg.norm(fwd)
        world_up = np.array([0.0, 0.0, 1.0])
        right = np.cross(fwd, world_up)
        right /= np.linalg.norm(right)
        down = np.cross(fwd, right)
        R_enu = np.vstack([right, down, fwd])

        # Invert X_enu = true_scale * R_true @ X_raw + t_true to get raw SfM pose
        raw_c = (R_true.T @ (enu_c - t_true)) / true_scale
        R_raw = R_enu @ R_true
        t_raw = -R_raw @ raw_c

        rel_path = f"videos/dji123/{i + 1:06d}.jpg"
        engine_name = f"image_{i:06d}.jpg"
        names[rel_path] = engine_name
        shots[engine_name] = {
            "camera": "1",
            "rotation": cv2.Rodrigues(R_raw)[0].ravel().tolist(),
            "translation": t_raw.tolist(),
        }
        true_enu_centers[engine_name] = enu_c

        img_path = images_dir / rel_path
        _make_jpeg(img_path)
        lat, lon, alt = _enu_to_latlon(lat0, lon0, alt0, *enu_c)
        inject_gps_exif(img_path, lat, lon, alt)

    if with_phone_outliers:
        # Add 2 phone photos with +46m ellipsoid altitude offset and 25m horizontal error
        for j, angle_deg in enumerate([20, 200]):
            ang = math.radians(angle_deg)
            enu_c = np.array([8.0 * math.cos(ang), 8.0 * math.sin(ang), -3.0])
            fwd = np.array([-math.cos(ang), -math.sin(ang), 0.1])
            fwd /= np.linalg.norm(fwd)
            right = np.cross(fwd, np.array([0.0, 0.0, 1.0]))
            right /= np.linalg.norm(right)
            down = np.cross(fwd, right)
            R_enu = np.vstack([right, down, fwd])
            raw_c = (R_true.T @ (enu_c - t_true)) / true_scale
            R_raw = R_enu @ R_true
            t_raw = -R_raw @ raw_c

            rel_path = f"photos/PXL_{j}.jpg"
            engine_name = f"image_{100 + j:06d}.jpg"
            names[rel_path] = engine_name
            shots[engine_name] = {
                "camera": "1",
                "rotation": cv2.Rodrigues(R_raw)[0].ravel().tolist(),
                "translation": t_raw.tolist(),
            }
            true_enu_centers[engine_name] = enu_c

            img_path = images_dir / rel_path
            _make_jpeg(img_path)
            # Corrupt phone GPS by +25m East and +46m altitude
            lat, lon, alt = _enu_to_latlon(lat0, lon0, alt0, enu_c[0] + 25.0, enu_c[1] - 18.0, enu_c[2] + 46.0)
            inject_gps_exif(img_path, lat, lon, alt)

    scene = {
        "cameras": {
            "1": {
                "projection_type": "brown",
                "width": 3840,
                "height": 2160,
                "focal_x": 0.75,
                "focal_y": 0.75,
                "c_x": 0.0,
                "c_y": 0.0,
                "k1": 0.0,
                "k2": 0.0,
                "k3": 0.0,
                "p1": 0.0,
                "p2": 0.0,
            }
        },
        "shots": shots,
    }
    return scene, images_dir, names, true_enu_centers, (lat0, lon0, alt0), (true_scale, R_true, t_true)


def test_read_gps_exif_round_trip(tmp_path):
    north_east = tmp_path / "ne.jpg"
    _make_jpeg(north_east)
    inject_gps_exif(north_east, 48.191234, 16.085432, 449.75)
    lat, lon, alt = read_gps_exif(north_east)
    assert abs(lat - 48.191234) < 1e-6
    assert abs(lon - 16.085432) < 1e-6
    assert abs(alt - 449.75) < 1e-2

    south_west = tmp_path / "sw.jpg"
    _make_jpeg(south_west)
    inject_gps_exif(south_west, -33.8688, -151.2093, -12.5)
    lat, lon, alt = read_gps_exif(south_west)
    assert abs(lat - (-33.8688)) < 1e-6
    assert abs(lon - (-151.2093)) < 1e-6
    assert abs(alt - (-12.5)) < 1e-2

    no_gps = tmp_path / "plain.jpg"
    _make_jpeg(no_gps)
    assert read_gps_exif(no_gps) is None


def test_georeference_recovers_enu_scale_heading_and_preserves_rays(tmp_path):
    scene, images_dir, names, true_enu, (lat0, lon0, alt0), (true_scale, R_true, t_true) = _build_synthetic_orbit(
        tmp_path, with_phone_outliers=True
    )
    original_scene = copy.deepcopy(scene)
    orig_cams = camera_records(original_scene)

    # Pick a 3D rock point in raw SfM space and project it into camera 0 before georeferencing.
    rock_enu = np.array([1.2, -0.8, -1.5])
    rock_raw = (R_true.T @ (rock_enu - t_true)) / true_scale
    orig_px = project_pixels(orig_cams["image_000000.jpg"], rock_raw)[0]

    matrix, gps_records = georeference_scene(scene, images_dir, names)
    assert matrix is not None
    assert len(gps_records) == 9  # 1 origin + 8 DJI video frames (2 phone photos excluded)
    assert abs(gps_records[0]["latitude"] - lat0) < 1e-6
    assert abs(gps_records[0]["longitude"] - lon0) < 1e-6
    assert abs(gps_records[0]["abs_alt"] - alt0) < 1e-2

    new_cams = camera_records(scene)
    # Every camera — including the phone photos — lands at its true ENU metric position!
    for engine_name, expected_center in true_enu.items():
        np.testing.assert_allclose(new_cams[engine_name]["center"], expected_center, atol=1e-2)

    # Transforming the rock point by `matrix` lands at `rock_enu` and projects to the exact same pixel.
    rock_transformed = (matrix[:3, :3] @ rock_raw) + matrix[:3, 3]
    np.testing.assert_allclose(rock_transformed, rock_enu, atol=1e-2)
    new_px = project_pixels(new_cams["image_000000.jpg"], rock_transformed)[0]
    np.testing.assert_allclose(new_px, orig_px, atol=1e-5)

    # Camera ray from the pixel passes right through the transformed rock point.
    ray = camera_ray(new_cams["image_000000.jpg"], tuple(new_px), (2160, 3840))
    to_rock = rock_transformed - new_cams["image_000000.jpg"]["center"]
    to_rock /= np.linalg.norm(to_rock)
    np.testing.assert_allclose(ray, to_rock, atol=1e-6)


def test_georeference_falls_back_to_horizon_leveling_without_gps(tmp_path):
    scene, images_dir, names, _, _, _ = _build_synthetic_orbit(tmp_path)
    # Replace all tagged frames with untagged JPEGs.
    for rel_path in names:
        _make_jpeg(images_dir / rel_path)

    matrix, gps_records = georeference_scene(scene, images_dir, names)
    assert matrix is not None
    assert gps_records == []
    # Pure rotation (scale = 1, zero translation)
    np.testing.assert_allclose(matrix[:3, :3].T @ matrix[:3, :3], np.eye(3), atol=1e-6)
    np.testing.assert_allclose(matrix[:3, 3], np.zeros(3), atol=1e-6)
    for shot in scene["shots"].values():
        R, _ = cv2.Rodrigues(np.asarray(shot["rotation"], dtype=float))
        assert abs(R[0, 2]) < 1e-6
