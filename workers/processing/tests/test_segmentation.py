import numpy as np

from felslager_processing.detection.segmentation import mask_outline


def test_only_prompted_component():
    mask = np.zeros((100, 100), np.uint8)
    mask[10:30, 20:40] = 1
    mask[40:99, 40:99] = 1
    assert sorted(mask_outline(mask, (25, 15))) == [[20, 10], [20, 29], [39, 10], [39, 29]]
    assert mask_outline(mask, (0, 0)) == []
