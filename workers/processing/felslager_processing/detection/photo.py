"""Standalone detection in the photo's upright, full-resolution pixel space."""
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps

from .runner import MODEL, get_detection_model


def _has_thumbnail_only(source: Image.Image) -> bool:
    # DJI stills can include a second JPEG in the MPF index. Pillow exposes
    # this thumbnail as an animation frame. Decode only the primary image.
    if source.format != "MPO":
        return False
    entries = source.mpinfo.get(0xB002, ())
    return (len(entries) == 2
            and entries[0]["Attribute"]["MPType"] == "Baseline MP Primary Image"
            and entries[1]["Attribute"]["MPType"].startswith("Large Thumbnail"))


def load_photo(path: Path):
    with Image.open(path, formats=("JPEG", "PNG", "WEBP")) as source:
        animated = getattr(source, "is_animated", False)
        if source.width * source.height > 64_000_000 or (animated and not _has_thumbnail_only(source)):
            raise ValueError("Expected a still photograph up to 64 megapixels")
        return ImageOps.exif_transpose(source).convert("RGB")


def detect_photo(path: Path, confidence=0.3, iou=0.5, multi_scale=False, progress=None):
    from .inference.tiled_inference import merge_detections_nms, predict_tiled

    original = cv2.cvtColor(np.asarray(load_photo(path)), cv2.COLOR_RGB2BGR)
    height, width = original.shape[:2]
    model = get_detection_model(MODEL)
    candidates = []
    scales = (1, 1.5) if multi_scale else (1,)
    for index, scale in enumerate(scales):
        size = (round(width * scale), round(height * scale))
        image = original if scale == 1 else cv2.resize(original, size)
        h, w = image.shape[:2]

        def report(done, total):
            if progress:
                progress(round(95 * (index + done / total) / len(scales)))

        frame = predict_tiled(model, image, conf_threshold=confidence,
                              nms_iou_threshold=iou, batch_size=8, progress=report)
        # We round each dimension independently. Use actual sizes for odd photos.
        limits = np.array([width, height, width, height])
        ratio = limits / [w, h, w, h]
        for hit in frame.detections:
            hit.class_name = hit.class_name.strip().lower()
            if hit.class_name not in {"bolt", "anchor", "belay"}:
                continue
            box = np.clip(hit.bbox_xyxy * ratio, 0, limits)
            if box[2] > box[0] and box[3] > box[1]:
                hit.bbox_xyxy = box
                candidates.append(hit)

    return {"width": width, "height": height, "detections": [
        {"bbox": hit.bbox_xyxy.tolist(), "class": hit.class_name, "confidence": hit.confidence}
        for hit in merge_detections_nms(candidates, iou)
    ]}


def process_photo(job: dict):
    from .. import api

    path = Path(job["inputPath"])
    job_id = job["id"]
    options = job["options"]
    api.report_progress(job_id, "detecting", 0)
    if options.get("mode") == "stitch":
        if options.get("detectBolts"):
            from .stitch import stitch_photos_with_detections
            jpeg_bytes, width, height, count, detections = stitch_photos_with_detections(
                path,
                stitch_mode=options.get("stitchMode", "auto"),
                max_dimension=options.get("maxDimension", 6000),
                confidence=options.get("confidence", 0.25),
                progress=lambda value: api.report_progress(job_id, "detecting", value),
            )
            api.request(
                "POST",
                f"/worker/{job_id}/photo/image",
                data=jpeg_bytes,
                headers={
                    "Content-Type": "image/jpeg",
                    "X-Image-Width": str(width),
                    "X-Image-Height": str(height),
                    "X-Image-Count": str(count),
                    "X-Finalize": "false",
                },
            )
            api.request(
                "POST",
                f"/worker/{job_id}/photo",
                json={"width": width, "height": height, "count": count, "detections": detections},
            )
            return
        from .stitch import stitch_photos
        jpeg_bytes, width, height, count = stitch_photos(
            path,
            stitch_mode=options.get("stitchMode", "auto"),
            max_dimension=options.get("maxDimension", 6000),
            progress=lambda value: api.report_progress(job_id, "detecting", value),
        )
        api.request(
            "POST",
            f"/worker/{job_id}/photo/image",
            data=jpeg_bytes,
            headers={
                "Content-Type": "image/jpeg",
                "X-Image-Width": str(width),
                "X-Image-Height": str(height),
                "X-Image-Count": str(count),
            },
        )
        return
    if options.get("mode") == "structures":
        from .structures import detect_structures
        result = detect_structures(path)
    elif "points" in options:
        from .segmentation import segment_photo
        result = segment_photo(path, options["points"])
    else:
        result = detect_photo(path, options["confidence"], options["iou"], options["multiScale"],
                              lambda value: api.report_progress(job_id, "detecting", value))
    api.request("POST", f"/worker/{job_id}/photo", json=result)
