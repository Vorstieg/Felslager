"""Tests for DJI SRT GPS parsing and lossless EXIF injection into video frames."""
import io
import logging
import shutil
import subprocess
from pathlib import Path
from unittest.mock import Mock

from PIL import Image
import pytest

from felslager_processing import api as client
from felslager_processing import capture
from felslager_processing.gps_exif import (
    find_matching_srt,
    inject_gps_exif,
    parse_srt_gps,
    tag_video_frames,
)


def _make_jpeg(path: Path) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), color=(120, 80, 40)).save(buf, format="JPEG", quality=90)
    raw = buf.getvalue()
    path.write_bytes(raw)
    return raw


def _dms_to_deg(dms, ref: str) -> float:
    deg = float(dms[0]) + float(dms[1]) / 60.0 + float(dms[2]) / 3600.0
    return -deg if ref in ("S", "W") else deg


def test_modern_dji_srt_and_lossless_jpeg_scan_data(tmp_path):
    srt = tmp_path / "DJI_0001.SRT"
    srt.write_text(
        "1\n00:00:00,000 --> 00:00:01,000\n"
        "<font>[latitude: 48.006656] [longitude: 16.035594] [rel_alt: 1.441 abs_alt: 444.755]</font>\n\n"
        "2\n00:00:02,000 --> 00:00:03,000\n"
        "<font>[latitude: 48.007000] [longitude: 16.036000] [rel_alt: 5.000]</font>\n"
    )
    frame0 = tmp_path / "000001.jpg"
    frame1 = tmp_path / "000002.jpg"
    orig0 = _make_jpeg(frame0)
    _make_jpeg(frame1)
    sos_before = orig0[orig0.index(b"\xff\xda"):]

    tagged = tag_video_frames([frame0, frame1], srt, start=0, interval=2, video_name="DJI_0001.MP4")
    assert tagged == 2

    # JPEG scan data must remain byte-for-byte unchanged.
    after0 = frame0.read_bytes()
    assert after0[after0.index(b"\xff\xda"):] == sos_before

    gps0 = Image.open(frame0).getexif().get_ifd(0x8825)
    assert _dms_to_deg(gps0[2], gps0[1]) == pytest.approx(48.006656, abs=1e-6)
    assert _dms_to_deg(gps0[4], gps0[3]) == pytest.approx(16.035594, abs=1e-6)
    assert gps0[5] == b"\x00" or gps0[5] == 0
    assert float(gps0[6]) == pytest.approx(444.755, abs=1e-3)

    # Frame 1 has only rel_alt -> GPSAltitude (tag 6) must NOT be populated.
    gps1 = Image.open(frame1).getexif().get_ifd(0x8825)
    assert _dms_to_deg(gps1[2], gps1[1]) == pytest.approx(48.007000, abs=1e-6)
    assert _dms_to_deg(gps1[4], gps1[3]) == pytest.approx(16.036000, abs=1e-6)
    assert 5 not in gps1 and 6 not in gps1


def test_legacy_gps_tuple_and_negative_hemispheres(tmp_path):
    srt = tmp_path / "legacy.srt"
    srt.write_text("1\n00:00:05,000 --> 00:00:06,000\nGPS(-33.868820, -151.209290, -12.5)\n")
    frame = tmp_path / "000001.jpg"
    _make_jpeg(frame)

    tagged = tag_video_frames([frame], srt, start=5, interval=1, video_name="legacy.mp4")
    assert tagged == 1

    gps = Image.open(frame).getexif().get_ifd(0x8825)
    assert gps[1] == "S"
    assert gps[3] == "W"
    assert _dms_to_deg(gps[2], gps[1]) == pytest.approx(-33.868820, abs=1e-6)
    assert _dms_to_deg(gps[4], gps[3]) == pytest.approx(-151.209290, abs=1e-6)
    assert gps[5] == b"\x01" or gps[5] == 1
    assert float(gps[6]) == pytest.approx(12.5, abs=1e-3)


def test_invalid_or_uncovered_srt_leaves_frames_untagged_and_warns(tmp_path, caplog):
    srt = tmp_path / "clip.srt"
    srt.write_text(
        "1\n00:00:00,000 --> 00:00:01,000\n"
        "[latitude: 999.0] [longitude: 16.0]\n\n"
        "2\n00:00:00,000 --> 00:00:01,000\n"
        "[latitude: 48.1] [longitude: 16.2]\n"
    )
    f0, f1 = tmp_path / "000001.jpg", tmp_path / "000002.jpg"
    _make_jpeg(f0)
    _make_jpeg(f1)

    with caplog.at_level(logging.WARNING, logger="felslager-worker"):
        tagged = tag_video_frames([f0, f1], srt, start=0, interval=10, video_name="clip.mp4")
    assert tagged == 1
    assert Image.open(f0).getexif().get_ifd(0x8825)
    assert not Image.open(f1).getexif().get_ifd(0x8825)
    assert "left untagged" in caplog.text


def test_find_matching_srt_case_insensitive_same_folder(tmp_path):
    subs = [
        ("other/dji_0001.srt", tmp_path / "other/dji_0001.srt"),
        ("nested/dji_0001.srt", tmp_path / "nested/dji_0001.srt"),
    ]
    assert find_matching_srt("nested/DJI_0001.MP4", subs) == tmp_path / "nested/dji_0001.srt"
    assert find_matching_srt("DJI_0001.MP4", subs) is None


def test_prepare_capture_tags_video_frames_and_ignores_lrf(monkeypatch, tmp_path):
    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg is required")
    source, work = tmp_path / "capture", tmp_path / "work"
    source.mkdir()
    work.mkdir()
    video = source / "DJI_0001.MP4"
    subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=64x64:r=2:d=3",
         "-c:v", "mpeg4", str(video)],
        check=True,
    )
    (source / "dji_0001.srt").write_text(
        "1\n00:00:00,000 --> 00:00:03,000\n"
        "[latitude: 48.006656] [longitude: 16.035594] [abs_alt: 444.755]\n"
    )
    (source / "DJI_0001.LRF").write_bytes(b"preview video ignored")

    monkeypatch.setattr(client, "check_cancelled", Mock())
    monkeypatch.setattr(client, "report_progress", Mock())

    prepared = capture.prepare_capture(
        {"id": "job", "options": {"preparing": {
            "videoFrameIntervalSeconds": 1, "videoStartSeconds": 0,
            "videoEndSeconds": None, "excludedPaths": [],
        }}},
        source,
        work,
    )
    frames = sorted((prepared / "videos").rglob("*.jpg"))
    assert len(frames) == 3
    for frame in frames:
        gps = Image.open(frame).getexif().get_ifd(0x8825)
        assert _dms_to_deg(gps[2], gps[1]) == pytest.approx(48.006656, abs=1e-6)
        assert _dms_to_deg(gps[4], gps[3]) == pytest.approx(16.035594, abs=1e-6)
        assert float(gps[6]) == pytest.approx(444.755, abs=1e-3)
