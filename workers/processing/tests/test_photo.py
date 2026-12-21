import numpy as np
from PIL import Image
import pytest

from felslager_processing.detection import photo


@pytest.mark.parametrize('orientation', range(1, 9))
def test_exif_orientation(tmp_path, orientation):
    path = tmp_path / 'image.png'
    image = Image.new("RGB", (81, 33))
    image.putpixel((0, 0), (255, 0, 0))
    image.save(path, exif=make_exif(orientation))
    upright = photo.load_photo(path)
    assert upright.size == ((81, 33) if orientation < 5 else (33, 81))
    expected = [(0, 0), (80, 0), (80, 32), (0, 32), (0, 0), (32, 0), (32, 80), (0, 80)]
    assert upright.getpixel(expected[orientation - 1]) == (255, 0, 0)


def make_exif(orientation):
    exif = Image.Exif()
    exif[274] = orientation
    return exif


def test_multiscale_original_pixels(tmp_path, monkeypatch):
    from felslager_processing.detection.inference import tiled_inference
    from felslager_processing.detection.domain.detection import Detection, FrameResult

    path = tmp_path / 'wall.jpg'
    Image.new("RGB", (803, 501)).save(path, exif=make_exif(6))
    sizes = []

    def predict(model, image, **options):
        assert options['conf_threshold'] == .42
        assert options['nms_iou_threshold'] == .2
        h, w = image.shape[:2]
        sizes.append((w, h))
        hit = Detection(bbox_xyxy=np.array([w * .25, h * .5, w * .5, h * .75]),
                        class_id=0, class_name="Bolt", confidence=.6 if w == 501 else .9)
        return FrameResult(detections=[hit])

    monkeypatch.setattr(photo, 'get_detection_model', lambda _: None)
    monkeypatch.setattr(tiled_inference, 'predict_tiled', predict)
    result = photo.detect_photo(path, .42, .2, True)
    assert sizes == [(501, 803), (752, 1204)]
    assert result == {'width': 501, 'height': 803, 'detections': [
        {'class': 'bolt', 'confidence': .9, 'bbox': pytest.approx([125.25, 401.5, 250.5, 602.25])}]}


def test_mpo_primary_with_embedded_thumbnail(tmp_path):
    path = tmp_path / "wall.jpg"
    primary = Image.new("RGB", (81, 33), "red")
    secondary = Image.new("RGB", (16, 8), "blue")
    primary.save(path, format="MPO", save_all=True, append_images=[secondary])
    with pytest.raises(ValueError, match="still photograph"):
        photo.load_photo(path)

    # Pillow writes an undefined second MP type. Mark that entry 0x010001
    # (large VGA thumbnail), as in the two-image DJI JPEGs.
    data = bytearray(path.read_bytes())
    with Image.open(path) as mpo:
        size = mpo.mpinfo[0xB002][0]["Size"]
    first = data.index((0x030000).to_bytes(4, "little") + size.to_bytes(4, "little"))
    data[first + 16:first + 20] = (0x010001).to_bytes(4, "little")
    path.write_bytes(data)
    image = photo.load_photo(path)
    assert image.size == primary.size
    assert image.getpixel((0, 0))[0] > 240


def test_reject_animated_png(tmp_path):
    path = tmp_path / "moving.png"
    Image.new("RGB", (10, 10)).save(
        path, save_all=True, append_images=[Image.new("RGB", (10, 10), "blue")]
    )
    with pytest.raises(ValueError, match="still photograph"):
        photo.load_photo(path)


def test_project_detections_to_panorama_deduplicates_overlap(tmp_path, monkeypatch):
    import cv2 as cv
    from felslager_processing.detection import stitch

    # Create a rich synthetic textured wall panorama (800x400) and two overlapping 500x400 crops
    rng = np.random.default_rng(42)
    pano = np.full((400, 800, 3), 140, dtype=np.uint8)
    for _ in range(350):
        x, y = int(rng.integers(10, 790)), int(rng.integers(10, 390))
        r = int(rng.integers(4, 18))
        color = tuple(int(c) for c in rng.integers(40, 230, size=3))
        cv.circle(pano, (x, y), r, color, -1)

    left_path = tmp_path / "000.img"
    right_path = tmp_path / "001.img"
    Image.fromarray(cv.cvtColor(pano[:, 0:500], cv.COLOR_BGR2RGB)).save(left_path, format="JPEG", quality=95)
    Image.fromarray(cv.cvtColor(pano[:, 300:800], cv.COLOR_BGR2RGB)).save(right_path, format="JPEG", quality=95)

    # Bolt at pano x=400, y=200 appears in BOTH left (x=400) and right (x=100);
    # another bolt at pano x=650, y=150 appears only in right (x=350).
    def fake_detect(p, confidence=0.25, iou=0.5, multi_scale=False):
        if p == left_path:
            return {
                "width": 500,
                "height": 400,
                "detections": [{"bbox": [390.0, 190.0, 410.0, 210.0], "class": "bolt", "confidence": 0.72}],
            }
        return {
            "width": 500,
            "height": 400,
            "detections": [
                {"bbox": [90.0, 190.0, 110.0, 210.0], "class": "bolt", "confidence": 0.91},
                {"bbox": [340.0, 140.0, 360.0, 160.0], "class": "anchor", "confidence": 0.85},
            ],
        }

    monkeypatch.setattr(stitch, "detect_photo", fake_detect)
    projected = stitch.project_detections_to_panorama([left_path, right_path], pano)
    assert len(projected) == 2
    by_class = {d["class"]: d for d in projected}
    assert by_class["bolt"]["confidence"] == pytest.approx(0.91)
    bx1, by1, bx2, by2 = by_class["bolt"]["bbox"]
    assert abs((bx1 + bx2) / 2 - 400.0) < 3.0
    assert abs((by1 + by2) / 2 - 200.0) < 3.0
    ax1, ay1, ax2, ay2 = by_class["anchor"]["bbox"]
    assert abs((ax1 + ax2) / 2 - 650.0) < 3.0
    assert abs((ay1 + ay2) / 2 - 150.0) < 3.0
