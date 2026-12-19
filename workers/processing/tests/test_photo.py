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
