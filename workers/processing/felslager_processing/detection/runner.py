"""Bolt inference and calibrated projection onto the reconstruction mesh."""
from concurrent.futures import ThreadPoolExecutor
import json
import logging
import os
from pathlib import Path
import pathlib
import sys

import cv2
import numpy as np

from .. import api as client
from ..errors import ReconstructionError
from ..provenance import digest
from ..reconstruction import camera_ray, load_cameras

logger = logging.getLogger("felslager-worker")

MODEL = Path(os.environ.get("BOLT_MODEL_PATH", str(Path(__file__).resolve().parents[2] / "models/bolt_detector_v3_yolo26s.pt")))
DETECTION_MODEL = None


def run_detection(job_id: str, images: Path, model_path: Path, model_glb: Path, reconstruction: Path, out: Path, job_name: str, image_names: dict[str, str], coordinate_system: str = "Z_UP", placement_method: str = "triangle", cached_detections: Path | None = None, options: dict | None = None):
    detection_options = (options or {}).get("detecting", {})
    if cached_detections is None:
        from felslager_processing.detection.inference import predict_tiled
        model = get_detection_model(model_path)
        cached = None
        detector = {"modelSha256": digest(model_path)}
    else:
        cached_document = json.loads(cached_detections.read_text())
        cached = {frame['image']: frame['detections'] for frame in cached_document['frames']}
        detector = cached_document.get('detector', {})
    stage = 'positioning' if cached is not None else 'detecting'
    cameras = load_cameras(reconstruction)
    detection_rays = []
    frame_results = []
    exported_cameras = {}
    calibrated = {}
    supported_detections = 0
    image_paths = sorted(p for p in images.rglob("*") if p.is_file() and p.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff"})
    if cached is not None:
        available = {p.relative_to(images).as_posix() for p in image_paths}
        if not set(cached).issubset(available):
            raise ReconstructionError('Original detection images are missing')
        image_paths = [p for p in image_paths if p.relative_to(images).as_posix() in cached]
    total_images = len(image_paths)
    if not total_images:
        raise RuntimeError("No supported source images were found for bolt detection")
    # Cameras belong to reconstructed images even when YOLO finds no bolts.
    for image_path in image_paths:
        relative = image_path.relative_to(images).as_posix()
        cam = cameras.get(image_names.get(relative, image_path.name))
        if cam:
            exported_cameras[relative] = cam["center"].tolist()
            calibrated[relative] = {"camera": cam["camera"], "rotation": cam["R"].tolist(),
                                    "center": cam["center"].tolist()}
    if not exported_cameras:
        raise ReconstructionError("Reconstructed cameras do not match any uploaded images")
    client.report_progress(job_id, stage, 78, 0, total_images)
    work_items = []
    for image_index, image_path in enumerate(image_paths, start=1):
        relative = image_path.relative_to(images).as_posix()
        cam = cameras.get(image_names.get(relative, image_path.name))
        work_items.append((image_index, image_path, relative, cam))

    with ThreadPoolExecutor(max_workers=1) as io_pool:
        next_load = None
        for idx, (image_index, image_path, relative, cam) in enumerate(work_items):
            client.check_cancelled(job_id)
            if not cam:
                if image_index % 10 == 0 or image_index == total_images:
                    client.report_progress(job_id, stage, 78 + round(20 * image_index / total_images), image_index, total_images)
                continue
            image = next_load.result() if next_load is not None else cv2.imread(str(image_path))
            next_load = None
            for lookahead in work_items[idx + 1:]:
                if lookahead[3] is not None:
                    next_load = io_pool.submit(cv2.imread, str(lookahead[1]))
                    break
            if image is None:
                raise ReconstructionError(f"Could not read reconstructed source image: {relative}")
            if cached is None:
                result = predict_tiled(model, image, tile_size=640, overlap_ratio=detection_options.get("tileOverlap", 0.2),
                                       conf_threshold=detection_options.get("confidence", 0.25),
                                       nms_iou_threshold=detection_options.get("suppressionIoU", 0.5), batch_size=32)
                records = [{"bbox_xyxy": [float(x) for x in det.bbox_xyxy], "confidence": float(det.confidence), "class_name": det.class_name} for det in result.detections]
            else:
                records = cached[relative]
            detections = []
            for original in records:
                bbox = original['bbox_xyxy']
                confidence = original['confidence']
                class_name = original['class_name']
                record = {"bbox_xyxy": bbox, "confidence": confidence, "class_name": class_name}
                detections.append(record)
                if class_name.lower() not in {"bolt", "anchor", "belay"}:
                    continue
                x = (bbox[0] + bbox[2]) / 2
                y = (bbox[1] + bbox[3]) / 2
                supported_detections += 1
                try:
                    direction = camera_ray(cam, (x, y), image.shape)
                except ReconstructionError:
                    record["mapping"] = "distortion_unconverged"
                    logger.warning("Skipping detection in %s at (%.1f, %.1f): camera distortion inversion did not converge",
                                   relative, x, y)
                    continue
                ray_index = len(detection_rays)
                record["rayIndex"] = ray_index
                x1, y1 = max(0, int(x) - 160), max(0, int(y) - 160)
                x2, y2 = min(image.shape[1], int(x) + 160), min(image.shape[0], int(y) + 160)
                crop_name = f"hit_{ray_index:05d}.jpg"
                crop = image[y1:y2, x1:x2].copy()
                cv2.circle(crop, (int(x) - x1, int(y) - y1), 18, (0, 255, 255), 2)
                if not cv2.imwrite(str(out / crop_name), crop):
                    raise ReconstructionError("Could not write a detection crop")
                pixel = np.array([x * cam["width"] / image.shape[1], y * cam["height"] / image.shape[0]])
                edge_dist = float(np.linalg.norm((pixel - [cam["width"] / 2, cam["height"] / 2]) / [cam["width"], cam["height"]]))
                detection_rays.append({
                    "cam_pos": cam["center"].tolist(),
                    "ray": direction.tolist(),
                    "conf": confidence,
                    "class": class_name,
                    "img": relative,
                    "crop": crop_name,
                    "uv": [x, y],
                    "edge_dist": edge_dist,
                })
                if len(detection_rays) >= 1500:
                    break
            frame_results.append({"image": relative, "detections": detections})
            if image_index % 10 == 0 or image_index == total_images:
                client.report_progress(job_id, stage, 78 + round(20 * image_index / total_images), image_index, total_images)
            if len(detection_rays) >= 1500:
                break
    (out / "detections.json").write_text(json.dumps({"frames": frame_results, "calibration": calibrated, "detector": detector}, indent=2))
    project = {"detector": detector, "name": job_name, "hits": [], "detectionRays": detection_rays, "gps": [],
               "cameras": exported_cameras, "coordinateSystem": coordinate_system,
               "mapping": {"detections": supported_detections, "rays": len(detection_rays),
                           "truncated": len(detection_rays) >= 1500}}
    (out / "project.json").write_text(json.dumps(project, indent=2))


def get_detection_model(model_path: Path):
    global DETECTION_MODEL
    if DETECTION_MODEL is None:
        if sys.platform == "win32":
            pathlib.PosixPath = pathlib.WindowsPath
        from ultralytics import YOLO
        DETECTION_MODEL = YOLO(str(model_path))
    return DETECTION_MODEL

