"""Parse DJI SRT telemetry sidecars and inject lossless GPS EXIF into JPEG frames."""
from __future__ import annotations

from bisect import bisect_right
import logging
import math
from pathlib import Path
import re
import struct

logger = logging.getLogger("felslager-worker")

_TIME_RANGE_RE = re.compile(
    r"(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})"
)
_LAT_RE = re.compile(r"\blatitude\s*[:=]\s*([+-]?\d+(?:\.\d+)?)", re.IGNORECASE)
_LON_RE = re.compile(r"\blongitude\s*[:=]\s*([+-]?\d+(?:\.\d+)?)", re.IGNORECASE)
_ABS_ALT_RE = re.compile(r"\babs_alt\s*[:=]\s*([+-]?\d+(?:\.\d+)?)", re.IGNORECASE)
_LEGACY_GPS_RE = re.compile(
    r"\bGPS\s*\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([+-]?\d+(?:\.\d+)?))?\s*\)",
    re.IGNORECASE,
)


def _hms_to_seconds(h: str, m: str, s: str, ms: str) -> float:
    return int(h) * 3600.0 + int(m) * 60.0 + int(s) + int(ms) / 1000.0


def _valid_coords(lat: float, lon: float) -> bool:
    return (
        math.isfinite(lat)
        and math.isfinite(lon)
        and -90.0 <= lat <= 90.0
        and -180.0 <= lon <= 180.0
        and not (lat == 0.0 and lon == 0.0)
    )


def _valid_alt(alt: float | None) -> float | None:
    if alt is None or not math.isfinite(alt) or not (-500.0 <= alt <= 15000.0):
        return None
    return alt


def parse_srt_gps(srt_path: Path) -> list[tuple[float, float, float, float, float | None]]:
    """Return sorted (start_s, end_s, lat, lon, abs_alt) tuples from a DJI SRT file."""
    try:
        text = srt_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []

    cues: list[tuple[float, float, float, float, float | None]] = []
    blocks = re.split(r"\r?\n\s*\r?\n", text.strip())
    for block in blocks:
        time_match = _TIME_RANGE_RE.search(block)
        if not time_match:
            continue
        start_s = _hms_to_seconds(*time_match.groups()[:4])
        end_s = _hms_to_seconds(*time_match.groups()[4:])
        if end_s < start_s:
            continue

        lat = lon = alt = None
        lat_m, lon_m = _LAT_RE.search(block), _LON_RE.search(block)
        if lat_m and lon_m:
            lat = float(lat_m.group(1))
            lon = float(lon_m.group(1))
            alt_m = _ABS_ALT_RE.search(block)
            if alt_m:
                alt = _valid_alt(float(alt_m.group(1)))
        else:
            legacy_m = _LEGACY_GPS_RE.search(block)
            if legacy_m:
                lat = float(legacy_m.group(1))
                lon = float(legacy_m.group(2))
                if legacy_m.group(3) is not None:
                    alt = _valid_alt(float(legacy_m.group(3)))

        if lat is not None and lon is not None and _valid_coords(lat, lon):
            cues.append((start_s, end_s, lat, lon, alt))

    cues.sort(key=lambda c: c[0])
    return cues


def lookup_gps(
    cues: list[tuple[float, float, float, float, float | None]],
    starts: list[float],
    timestamp: float,
    max_gap: float = 0.5,
) -> tuple[float, float, float | None] | None:
    """Find the GPS fix covering `timestamp`, or nearest within `max_gap` inside cue bounds."""
    if not cues:
        return None
    if timestamp < cues[0][0] - max_gap or timestamp > cues[-1][1] + max_gap:
        return None
    idx = bisect_right(starts, timestamp)
    best = None
    best_dist = float("inf")
    for candidate_idx in (idx - 1, idx):
        if 0 <= candidate_idx < len(cues):
            start_s, end_s, lat, lon, alt = cues[candidate_idx]
            if start_s <= timestamp <= end_s:
                return lat, lon, alt
            dist = min(abs(timestamp - start_s), abs(timestamp - end_s))
            if dist <= max_gap and dist < best_dist:
                best_dist = dist
                best = (lat, lon, alt)
    return best


def _dms_rationals(degrees: float) -> bytes:
    value = abs(degrees)
    deg = int(value)
    rem = (value - deg) * 60.0
    minutes = int(rem)
    sec_num = round((rem - minutes) * 60.0 * 1_000_000)
    if sec_num >= 60_000_000:
        sec_num -= 60_000_000
        minutes += 1
    if minutes >= 60:
        minutes -= 60
        deg += 1
    return struct.pack("<IIIIII", deg, 1, minutes, 1, sec_num, 1_000_000)


def build_gps_app1(lat: float, lon: float, abs_alt: float | None = None) -> bytes:
    """Build a standard EXIF 2.3 APP1 segment containing only GPS tags."""
    # TIFF header (8 bytes) + IFD0 (2 + 12 + 4 = 18 bytes) => GPS IFD starts at offset 26.
    gps_ifd_offset = 26
    num_entries = 7 if abs_alt is not None else 5
    data_offset = gps_ifd_offset + 2 + num_entries * 12 + 4

    entries: list[bytes] = []
    extra = bytearray()

    def add_inline(tag: int, typ: int, count: int, raw4: bytes) -> None:
        entries.append(struct.pack("<HHI4s", tag, typ, count, raw4))

    def add_offset(tag: int, typ: int, count: int, payload: bytes) -> None:
        offset = data_offset + len(extra)
        entries.append(struct.pack("<HHII", tag, typ, count, offset))
        extra.extend(payload)

    add_inline(0x0000, 1, 4, b"\x02\x03\x00\x00")
    add_inline(0x0001, 2, 2, (b"N" if lat >= 0 else b"S") + b"\x00\x00\x00")
    add_offset(0x0002, 5, 3, _dms_rationals(lat))
    add_inline(0x0003, 2, 2, (b"E" if lon >= 0 else b"W") + b"\x00\x00\x00")
    add_offset(0x0004, 5, 3, _dms_rationals(lon))
    if abs_alt is not None:
        add_inline(0x0005, 1, 1, (b"\x00" if abs_alt >= 0 else b"\x01") + b"\x00\x00\x00")
        add_offset(0x0006, 5, 1, struct.pack("<II", round(abs(abs_alt) * 1000), 1000))

    tiff = (
        b"II"
        + struct.pack("<HI", 42, 8)
        + struct.pack("<H", 1)
        + struct.pack("<HHII", 0x8825, 4, 1, gps_ifd_offset)
        + struct.pack("<I", 0)
        + struct.pack("<H", len(entries))
        + b"".join(entries)
        + struct.pack("<I", 0)
        + bytes(extra)
    )
    payload = b"Exif\x00\x00" + tiff
    return b"\xff\xe1" + struct.pack(">H", len(payload) + 2) + payload


def inject_gps_exif(jpeg_path: Path, lat: float, lon: float, abs_alt: float | None = None) -> None:
    """Insert a GPS EXIF APP1 segment into a JPEG without touching scan data."""
    data = jpeg_path.read_bytes()
    if len(data) < 4 or data[:2] != b"\xff\xd8":
        raise ValueError(f"Not a valid JPEG file: {jpeg_path}")
    # Preserve JFIF APP0 at the start when present.
    insert_at = 2
    if data[2:4] == b"\xff\xe0" and len(data) >= 6:
        app0_len = struct.unpack(">H", data[4:6])[0]
        if 2 + 2 + app0_len <= len(data):
            insert_at = 4 + app0_len
    app1 = build_gps_app1(lat, lon, abs_alt)
    jpeg_path.write_bytes(data[:insert_at] + app1 + data[insert_at:])


def find_matching_srt(video_name: str, subtitles: list[tuple[str, Path]]) -> Path | None:
    """Find a matching SRT sidecar in the same folder with the same stem (case-insensitive)."""
    vp = Path(video_name)
    target_parent = vp.parent.as_posix().lower()
    target_stem = vp.stem.lower()
    for srt_name, srt_path in subtitles:
        sp = Path(srt_name)
        if sp.parent.as_posix().lower() == target_parent and sp.stem.lower() == target_stem:
            return srt_path
    return None


def tag_video_frames(
    frames: list[Path],
    srt_path: Path | None,
    start: float,
    interval: float,
    video_name: str,
) -> int:
    """Tag extracted video frames with GPS EXIF from a matching DJI SRT sidecar."""
    if srt_path is None:
        return 0
    cues = parse_srt_gps(srt_path)
    if not cues:
        logger.warning("SRT sidecar %s for %s contains no valid GPS coordinates; leaving %d frames untagged",
                       srt_path.name, video_name, len(frames))
        return 0
    starts = [c[0] for c in cues]
    tagged = 0
    for idx, frame in enumerate(frames):
        timestamp = float(start) + idx * float(interval)
        fix = lookup_gps(cues, starts, timestamp)
        if fix is None:
            continue
        inject_gps_exif(frame, *fix)
        tagged += 1
    untagged = len(frames) - tagged
    if untagged:
        logger.warning("SRT sidecar %s covered %d/%d frames for %s; %d frames left untagged",
                       srt_path.name, tagged, len(frames), video_name, untagged)
    return tagged


def _rational_to_float(value) -> float:
    if isinstance(value, tuple) and len(value) == 2:
        num, den = value
        return float(num) / float(den) if den else float("nan")
    return float(value)


def read_gps_exif(image_path: Path) -> tuple[float, float, float | None] | None:
    """Read (latitude, longitude, abs_alt) from an image's EXIF GPS IFD."""
    from PIL import Image

    try:
        with Image.open(image_path) as img:
            gps_ifd = img.getexif().get_ifd(0x8825)
    except Exception:
        return None
    if not gps_ifd:
        return None
    lat_ref = gps_ifd.get(1)
    lat_dms = gps_ifd.get(2)
    lon_ref = gps_ifd.get(3)
    lon_dms = gps_ifd.get(4)
    if not (lat_ref and lat_dms and lon_ref and lon_dms) or len(lat_dms) != 3 or len(lon_dms) != 3:
        return None
    try:
        lat = (_rational_to_float(lat_dms[0])
               + _rational_to_float(lat_dms[1]) / 60.0
               + _rational_to_float(lat_dms[2]) / 3600.0)
        lon = (_rational_to_float(lon_dms[0])
               + _rational_to_float(lon_dms[1]) / 60.0
               + _rational_to_float(lon_dms[2]) / 3600.0)
    except (TypeError, ValueError, ZeroDivisionError):
        return None
    if str(lat_ref).strip().upper().startswith("S"):
        lat = -lat
    if str(lon_ref).strip().upper().startswith("W"):
        lon = -lon
    if not _valid_coords(lat, lon):
        return None

    abs_alt: float | None = None
    raw_alt = gps_ifd.get(6)
    if raw_alt is not None:
        try:
            alt_val = _rational_to_float(raw_alt)
            alt_ref = gps_ifd.get(5, 0)
            if isinstance(alt_ref, (bytes, bytearray)):
                below_sea = bool(alt_ref and alt_ref[0] == 1)
            else:
                below_sea = int(alt_ref) == 1
            if below_sea:
                alt_val = -alt_val
            abs_alt = _valid_alt(alt_val)
        except (TypeError, ValueError, ZeroDivisionError):
            abs_alt = None
    return lat, lon, abs_alt
