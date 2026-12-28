"""Media Load Video/Sequence — ComfyUI V3 custom node.

Loads MOV/MP4 video (upload or local path) or EXR/PNG/TIF/TIFF image-sequence
folders (local path) into an IMAGE tensor plus fps / frame_count / width / height.

Fast metadata probe, presentation-ordered packet index for eligible MOV/MP4
files, and selected-range decode from a keyframe with a guarded sequential
fallback. Output uses one preallocated canvas (no per-frame list accumulation).

output_fps is a free float (default 0 for Auto), independent of the temporal
preset. Auto uses the source rate for video and 25 fps for image sequences;
positive values override it. Presets NEVER override fps and NEVER resample
frames; they only pad the frame count via last-frame freeze:
  None      -> no temporal padding
  WAN       -> next 4n+1
  LTX 2.3   -> next 8n+1
  MiniMax H3 -> next 17n+5 (minimum 5)
"""
import os
import re
import sys
import math
import json
import asyncio
import secrets
import shutil
import hashlib
import stat
import tempfile
import threading
import subprocess
from collections import OrderedDict

import numpy as np
import torch

import folder_paths
from comfy_api.latest import ComfyExtension, io

# ponytail: OpenCV EXR reads require this flag before the first cv2.imread('.exr').
os.environ["OPENCV_IO_ENABLE_OPENEXR"] = "1"

WEB_DIRECTORY = "./web"

try:
    from .media_video_viewer import MediaVideoViewer
except ImportError:
    # Loaded as a bare file without package context (direct-file tests).
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from media_video_viewer import MediaVideoViewer

_VIDEO_EXTS = (".mov", ".mp4")
_SEQUENCE_EXTS = (".exr", ".png", ".tif", ".tiff")
_8BIT_FORMATS = ("yuvj420p", "yuvj422p", "yuvj444p", "rgb24", "rgba", "pal8")
_HIGHBIT_FORMATS = ("gbrpf32le", "gbrapf32le")
_HEX_RE = re.compile(r"#[0-9A-Fa-f]{6}\Z")
_PREVIEW_FILES = OrderedDict()
_LIVE_PROBE_CACHE = OrderedDict()
_VIDEO_INDEX_CACHE = OrderedDict()
_VIDEO_INDEX_CACHE_BYTES = 0
_VIDEO_INDEX_CACHE_LIMIT = 32 * 1024 * 1024
_VIDEO_INDEX_CACHE_MAX_ITEMS = 8
_VIDEO_INDEX_LOCK = threading.Lock()
_PREVIEW_LOCK = threading.Lock()
_PREVIEW_MAX_DIM = max(160, int(os.environ.get("MEDIA_LOADER_PREVIEW_MAX_DIM", "640")))
_BROWSER_CODECS = {"h264", "vp8", "vp9", "av1"}
_INDEXED_VIDEO_CODECS = {"h264", "hevc", "prores"}


def _register_video_source(path, codec):
    entry = (os.path.realpath(path), codec)
    for existing_token, existing_entry in _PREVIEW_FILES.items():
        if existing_entry == entry:
            _PREVIEW_FILES.move_to_end(existing_token)
            return "/media-loader/preview/{}".format(existing_token)
    token = secrets.token_urlsafe(24)
    _PREVIEW_FILES[token] = entry
    while len(_PREVIEW_FILES) > 16:
        _PREVIEW_FILES.popitem(last=False)
    return "/media-loader/preview/{}".format(token)


def _browser_preview_path(path, codec):
    if codec in _BROWSER_CODECS:
        return path
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise ValueError("ffmpeg is required to preview {} video in browser".format(codec))
    stat = os.stat(path)
    key = hashlib.sha256("v3:{}:{}:{}".format(os.path.realpath(path), stat.st_mtime_ns, stat.st_size).encode()).hexdigest()[:20]
    temp_dir = folder_paths.get_temp_directory()
    os.makedirs(temp_dir, exist_ok=True)
    output = os.path.join(temp_dir, "media_loader_live_{}.mp4".format(key))
    with _PREVIEW_LOCK:
        if os.path.isfile(output) and os.path.getsize(output) > 0:
            return output
        partial = output + ".part.mp4"
        command = [ffmpeg, "-nostdin", "-loglevel", "error", "-y", "-i", path,
                   "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1", "-vf",
                   "scale={0}:{0}:force_original_aspect_ratio=decrease:force_divisible_by=2".format(_PREVIEW_MAX_DIM),
                   "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
                   "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-ac", "2",
                   "-movflags", "+faststart", partial]
        try:
            result = subprocess.run(command, capture_output=True, text=True)
            if result.returncode:
                raise RuntimeError("preview proxy failed: {}".format(result.stderr.strip()))
            os.replace(partial, output)
        except Exception:
            if os.path.exists(partial):
                os.unlink(partial)
            raise
    return output


# Verify only Shiftloom's content-addressed, top-level inputs. Do not expose
# arbitrary files or their hashes. A current read is required even on repeated requests.
_INPUT_NAME = re.compile(r"sl-in-([0-9a-f]{64})(?:-[0-9]{1,10})?(?:-[0-9A-HJKMNP-TV-Z]{26})?\.(?:mov|mp4|png|wav|flac|jpg|jpeg|webp|bmp)")
_INPUT_CHECKS = asyncio.Semaphore(2)


def _check_shiftloom_input(name):
    match = _INPUT_NAME.fullmatch(name)
    if not match:
        return None
    path = os.path.join(folder_paths.get_input_directory(), name)
    try:
        before = os.lstat(path)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(path, flags), "rb") as stream:
            opened = os.fstat(stream.fileno())
            if not os.path.samestat(before, opened) or not stat.S_ISREG(opened.st_mode):
                return None
            digest = hashlib.sha256()
            size = 0
            while chunk := stream.read(1024 * 1024):
                size += len(chunk)
                if size > opened.st_size:
                    return None
                digest.update(chunk)
            after = os.lstat(path)
            if (not os.path.samestat(opened, after) or size != opened.st_size or size != after.st_size
                    or opened.st_mtime_ns != after.st_mtime_ns or after.st_nlink != 1):
                return None
            return size if digest.hexdigest() == match[1] else None
    except OSError:
        return None


try:
    from aiohttp import web as _web
    from server import PromptServer as _PromptServer

    @_PromptServer.instance.routes.get("/media-loader/verify-input")
    async def _verify_shiftloom_input(request):
        name = request.query.get("filename", "")
        nonce = request.query.get("nonce", "")
        if not _INPUT_NAME.fullmatch(name) or not re.fullmatch(r"[0-9A-HJKMNP-TV-Z]{26}", nonce):
            raise _web.HTTPNotFound()
        async with _INPUT_CHECKS:
            size = await asyncio.to_thread(_check_shiftloom_input, name)
        return _web.json_response({"filename": name, "nonce": nonce, "verified_bytes": size},
                                  headers={"Cache-Control": "no-store"})

    @_PromptServer.instance.routes.get("/media-loader/preview/{token}")
    async def _serve_video_preview(request):
        entry = _PREVIEW_FILES.get(request.match_info["token"])
        if not entry:
            raise _web.HTTPNotFound()
        path, codec = entry
        if not os.path.isfile(path) or os.path.splitext(path)[1].lower() not in _VIDEO_EXTS:
            raise _web.HTTPNotFound()
        preview_path = await asyncio.to_thread(_browser_preview_path, path, codec)
        return _web.FileResponse(preview_path, headers={"Cache-Control": "no-store", "Content-Disposition": "inline"})

    @_PromptServer.instance.routes.post("/media-loader/probe")
    async def _probe_media_live(request):
        try:
            return _web.json_response(_live_metadata(await request.json()))
        except (KeyError, TypeError, ValueError, OSError) as e:
            return _web.json_response({"error": str(e)}, status=400)

    @_PromptServer.instance.routes.get("/media-loader/frame-times/{token}")
    async def _serve_frame_times(request):
        entry = _PREVIEW_FILES.get(request.match_info["token"])
        if not entry:
            raise _web.HTTPNotFound()
        path, codec = entry
        if codec not in _BROWSER_CODECS or codec not in _INDEXED_VIDEO_CODECS:
            return _web.json_response({"frame_times": None})
        try:
            times = await asyncio.to_thread(_preview_frame_times, path)
        except (OSError, ValueError):
            times = None
        return _web.json_response({"frame_times": times})

    @_PromptServer.instance.routes.post("/media-loader/upload")
    async def _upload_media_uncapped(request):
        filename = request.query.get("filename", "")
        if filename != os.path.basename(filename) or os.path.splitext(filename)[1].lower() not in _VIDEO_EXTS:
            return _web.json_response({"error": "filename must be a MOV or MP4 basename"}, status=400)
        input_dir = folder_paths.get_input_directory()
        stem, extension = os.path.splitext(filename)
        target = os.path.join(input_dir, filename)
        suffix = 1
        while os.path.exists(target):
            target = os.path.join(input_dir, "{}_{}{}".format(stem, suffix, extension))
            suffix += 1
        partial = target + ".upload-" + secrets.token_urlsafe(8)
        output = open(partial, "xb")
        written = 0
        try:
            async for chunk in request.content.iter_chunked(8 * 1024 * 1024):
                await asyncio.to_thread(output.write, chunk)
                written += len(chunk)
            await asyncio.to_thread(output.flush)
            await asyncio.to_thread(os.fsync, output.fileno())
            output.close()
            os.replace(partial, target)
        except BaseException:
            output.close()
            if os.path.exists(partial):
                os.unlink(partial)
            raise
        return _web.json_response({"name": os.path.basename(target), "size": written})
except (ImportError, AttributeError):
    # Tests import the node without ComfyUI's running PromptServer.
    pass


# ---------------------------------------------------------------------------
# pure helpers (unit-testable, no media deps)
# ---------------------------------------------------------------------------

VIDEO_PRESETS = ("None", "WAN", "LTX 2.3", "MiniMax H3")

def _natural_key(name):
    # re.split(r'(\d+)', s) alternates non-digit/digit by parity, so element
    # types are consistent across names at every index -> safe to compare.
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", name)]


def _normalize_pad_color(value):
    return "#000000" if value == "image" else value


def _effective_output_fps(output_fps, source_fps):
    return float(output_fps) if output_fps > 0 else float(source_fps or 25.0)


def _hex_to_rgb01(hexstr):
    h = (hexstr or "").lstrip("#")
    return np.array([int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)], dtype=np.float32) / 255.0


def _align_count(count, preset):
    if preset == "WAN":
        return ((count - 2) // 4 + 1) * 4 + 1
    if preset == "LTX 2.3":
        return ((count - 2) // 8 + 1) * 8 + 1
    if preset == "MiniMax H3":
        return max(5, ((count - 5 + 16) // 17) * 17 + 5)
    return count


def _snap_last_frame(first_frame, last_frame, preset):
    # H3 preserves the entered OUT as the source endpoint; its generated OUT is
    # reported after source-range resolution, when only padding is added.
    if last_frame == -1 or preset in ("None", "MiniMax H3"):
        return last_frame
    duration = last_frame - first_frame + 1
    return first_frame + _align_count(duration, preset) - 1


def _resolve_frame_range(total_frames, first_frame, last_frame, preset):
    requested_last = total_frames - 1 if last_frame == -1 else last_frame
    if first_frame >= total_frames:
        raise ValueError("first_frame {} is outside source duration {}".format(first_frame, total_frames))
    if preset == "None" and requested_last >= total_frames:
        raise ValueError("last_frame {} is outside source duration {}".format(requested_last, total_frames))
    source_last = min(requested_last, total_frames - 1)
    if source_last < first_frame:
        raise ValueError("last_frame must be -1 or greater than or equal to first_frame")
    selected_count = source_last - first_frame + 1
    requested_count = requested_last - first_frame + 1
    if preset == "MiniMax H3":
        requested_last = first_frame + _align_count(requested_count, preset) - 1
    return first_frame, source_last, selected_count, requested_last, requested_count


def _padded_dim(dim, m):
    padded = math.ceil(dim / m) * m
    before = (padded - dim) // 2
    after = padded - dim - before
    return padded, before, after


def _align32(value):
    return ((value + 31) // 32) * 32


def _apply_rotation(img, rotation):
    # mirrors comfy_api video_types rotation: k = round(rotation // 90)
    if rotation:
        k = int(round(rotation // 90))
        return np.rot90(img, k=k, axes=(0, 1)).copy()
    return img


def _normalize_pixels(img, highbit):
    # high-bit (gbr*pf32le) is identity: NO /255, NO clamp (only EXR is clamped).
    if highbit:
        return img.astype(np.float32)
    return img.astype(np.float32) / 255.0


def _composite_alpha(rgb, alpha, pad_rgb):
    return rgb * alpha + pad_rgb * (1.0 - alpha)


# ---------------------------------------------------------------------------
# sequence loading
# ---------------------------------------------------------------------------

def _scan_sequence_dir(path):
    return [f for f in os.listdir(path) if os.path.splitext(f)[1].lower() in _SEQUENCE_EXTS]


def _probe_sequence_uniform(names, base):
    ref = None
    for name in names:
        fp = os.path.join(base, name)
        ext = os.path.splitext(name)[1].lower()
        if ext == ".exr":
            import cv2
            raw = cv2.imread(fp, cv2.IMREAD_UNCHANGED)
            if raw is None:
                raise ValueError("EXR read failed: {}".format(name))
            h, w = raw.shape[0], raw.shape[1]
            c = raw.shape[2] if raw.ndim == 3 else 1
        else:
            from PIL import Image, ImageOps
            with Image.open(fp) as im:
                im = ImageOps.exif_transpose(im)
                w, h = im.size
                c = len(im.getbands())
        cur = (h, w, c)
        if ref is None:
            ref = cur
        elif cur != ref:
            raise ValueError("sequence frame dimension mismatch: {} has {}, expected {}".format(name, cur, ref))
    if ref is None:
        raise ValueError("empty sequence")
    return ref


def _load_sequence_image(fp, pad_rgb):
    ext = os.path.splitext(fp)[1].lower()
    if ext == ".exr":
        import cv2
        raw = cv2.imread(fp, cv2.IMREAD_UNCHANGED)
        if raw is None:
            raise RuntimeError("EXR read failed: {}".format(fp))
        if raw.ndim == 2:
            raw = np.stack([raw, raw, raw], axis=-1)
        raw = raw.astype(np.float32)
        if raw.shape[2] == 4:
            clamped = np.clip(raw, 0.0, 1.0)
            rgb = clamped[..., :3][:, :, ::-1].copy()
            a = clamped[..., 3:4]
            return _composite_alpha(rgb, a, pad_rgb).astype(np.float32)
        rgb = np.clip(raw[..., :3], 0.0, 1.0)[:, :, ::-1].copy()
        return rgb.astype(np.float32)
    from PIL import Image, ImageOps
    with Image.open(fp) as im:
        im = ImageOps.exif_transpose(im)
        im = im.convert("RGBA")
    arr = np.asarray(im, dtype=np.float32) / 255.0
    rgb = arr[..., :3]
    a = arr[..., 3:4]
    return _composite_alpha(rgb, a, pad_rgb).astype(np.float32)


# ---------------------------------------------------------------------------
# video decode (PyAV, two-pass, single allocation)
# ---------------------------------------------------------------------------

def _decide_video_format(frame):
    alpha_channel = False
    for comp in frame.format.components:
        if comp.is_alpha or frame.format.name == "pal8":
            alpha_channel = True
            break
    if frame.format.name in _8BIT_FORMATS:
        highbit = False
        image_format = "rgba" if alpha_channel else "rgb24"
    else:
        highbit = True
        image_format = "gbrapf32le" if alpha_channel else "gbrpf32le"
    return image_format, highbit, alpha_channel


def _process_video_frame(frame, state, stream):
    import av
    image_format = state["image_format"]
    if image_format in _HIGHBIT_FORMATS and frame.width % 32 != 0:
        g_info = state["align_graph"]
        if g_info is None:
            pad_w = _align32(frame.width)
            pad_h = _align32(frame.height)
            g = av.filter.Graph()
            g_src = g.add_buffer(width=frame.width, height=frame.height,
                                 format=frame.format.name, time_base=stream.time_base)
            g_pad = g.add("pad", "{}:{}:0:0".format(pad_w, pad_h))
            g_fill = g.add("fillborders",
                           "left=0:right={}:top=0:bottom={}:mode=smear".format(pad_w - frame.width, pad_h - frame.height))
            g_sink = g.add("buffersink")
            g_src.link_to(g_pad)
            g_pad.link_to(g_fill)
            g_fill.link_to(g_sink)
            g.configure()
            g_info = (g, g_src, g_sink)
            state["align_graph"] = g_info
        g_info[1].push(frame)
        img = np.ascontiguousarray(
            g_info[2].pull().to_ndarray(format=image_format)[:frame.height, :frame.width])
    else:
        img = frame.to_ndarray(format=image_format)
    assert img.ndim == 3 and img.shape[2] in (3, 4), \
        "unexpected frame ndarray shape {} (expected HWC)".format(img.shape)
    img = _apply_rotation(img, frame.rotation)
    img = _normalize_pixels(img, state["highbit"])
    if img.shape[2] == 4:
        img = _composite_alpha(img[..., :3], img[..., 3:4], state["pad_rgb"])
    return np.ascontiguousarray(img)


def _video_index_key(path):
    stat = os.stat(path)
    return os.path.realpath(path), stat.st_mtime_ns, stat.st_size


def _cached_video_index(path, key=None):
    if key is None:
        key = _video_index_key(path)
    with _VIDEO_INDEX_LOCK:
        entry = _VIDEO_INDEX_CACHE.get(key)
        if entry is not None:
            _VIDEO_INDEX_CACHE.move_to_end(key)
        return entry


def _cache_video_index(path, entry, key=None):
    global _VIDEO_INDEX_CACHE_BYTES
    if key is None:
        key = _video_index_key(path)
    size = entry[0].nbytes + entry[1].nbytes
    if size > _VIDEO_INDEX_CACHE_LIMIT:
        return entry
    with _VIDEO_INDEX_LOCK:
        old = _VIDEO_INDEX_CACHE.pop(key, None)
        if old is not None:
            _VIDEO_INDEX_CACHE_BYTES -= old[0].nbytes + old[1].nbytes
        _VIDEO_INDEX_CACHE[key] = entry
        _VIDEO_INDEX_CACHE_BYTES += size
        while (_VIDEO_INDEX_CACHE_BYTES > _VIDEO_INDEX_CACHE_LIMIT
               or len(_VIDEO_INDEX_CACHE) > _VIDEO_INDEX_CACHE_MAX_ITEMS):
            _old_key, old = _VIDEO_INDEX_CACHE.popitem(last=False)
            _VIDEO_INDEX_CACHE_BYTES -= old[0].nbytes + old[1].nbytes
    return entry


def _build_video_index(path, codec, stream_frames, stream_start, time_base,
                       container_start, first_pts):
    """Return a defensible packet-PTS ordinal map for standard MOV/MP4 video."""
    key = _video_index_key(path)
    cached = _cached_video_index(path, key)
    if cached is not None:
        return cached
    if (os.path.splitext(path)[1].lower() not in _VIDEO_EXTS
            or codec not in _INDEXED_VIDEO_CODECS
            or not stream_frames or stream_start is None or time_base is None
            or first_pts is None):
        return None

    import av
    container = av.open(path)
    try:
        stream = container.streams.video[0]
        if (stream.codec_context.name != codec or stream.frames != stream_frames
                or stream.start_time != stream_start or stream.time_base != time_base):
            return None
        packet_pts = []
        packet_durations = []
        for packet in container.demux(stream):
            if not packet.size:
                continue
            if packet.is_corrupt or packet.is_discard or packet.pts is None:
                return None
            packet_pts.append(int(packet.pts))
            packet_durations.append(int(packet.duration or 0))
        if len(packet_pts) != stream_frames:
            return None
        ordered = sorted(zip(packet_pts, packet_durations))
        pts = [item[0] for item in ordered]
        if (len(pts) != len(set(pts)) or not pts or pts[0] != stream_start
                or first_pts != pts[0]):
            return None
        pts_array = np.asarray(pts, dtype=np.int64)
        duration_array = np.asarray([item[1] for item in ordered], dtype=np.int64)
        pts_array.setflags(write=False)
        duration_array.setflags(write=False)
        entry = (pts_array, duration_array, codec, stream_start, float(time_base),
                 container_start)
        if _video_index_key(path) != key:
            return None
        return _cache_video_index(path, entry, key)
    except (av.error.FFmpegError, OSError, OverflowError, ValueError):
        return None
    finally:
        container.close()


def _frame_geometry(frame):
    width, height = frame.width, frame.height
    rotation = frame.rotation or 0
    if rotation % 180:
        width, height = height, width
    return height, width


def _preview_frame_times(path):
    """Return presentation boundaries only when they differ from the nominal FPS ruler."""
    import av
    with av.open(path) as container:
        stream = container.streams.video[0]
        rate = stream.average_rate or stream.base_rate or stream.guessed_rate
        frame = next(container.decode(stream), None)
        if (not rate or frame is None or container.start_time is None
                or stream.frames > 250_000):
            return None
        index_args = (stream.codec_context.name, stream.frames, stream.start_time,
                      stream.time_base, container.start_time, frame.pts)
    index = _build_video_index(path, *index_args)
    if index is None:
        return None
    pts, durations, _codec, _start, time_base, container_start = index
    times = np.maximum(0, pts.astype(np.float64) * time_base - container_start / av.time_base)
    nominal = np.arange(len(times), dtype=np.float64) / float(rate)
    if np.max(np.abs(times - nominal)) < 0.001:
        return None
    last_duration = float(durations[-1]) * time_base
    end = float(times[-1]) + (last_duration if last_duration > 0 else 1 / float(rate))
    return times.round(6).tolist() + [end]


def _count_video_frames(path, expected_size):
    """Slow fallback for files without a defensible packet index; never converts pixels."""
    import av
    container = av.open(path)
    try:
        stream = container.streams.video[0]
        count = 0
        for frame in container.decode(stream):
            if _frame_geometry(frame) != expected_size:
                raise ValueError("video frame dimension mismatch at frame {}".format(count))
            count += 1
        if count == 0:
            raise RuntimeError("no video frames decoded: {}".format(path))
        return count
    finally:
        container.close()


def _video_probe(path, pad_rgb):
    import av
    container = av.open(path)
    try:
        stream = container.streams.video[0]
        frame = next(container.decode(stream), None)
        if frame is None:
            raise RuntimeError("no video frames decoded: {}".format(path))
        image_format, highbit, alpha = _decide_video_format(frame)
        state = {"image_format": image_format, "highbit": highbit, "alpha": alpha,
                 "align_graph": None, "pad_rgb": pad_rgb}
        img = _process_video_frame(frame, state, stream)
        H, W = img.shape[0], img.shape[1]
        source_fps = float(stream.average_rate or stream.base_rate or stream.guessed_rate or 1.0)
        if not math.isfinite(source_fps) or source_fps <= 0:
            source_fps = 1.0
        codec = stream.codec_context.name
        stream_frames = int(stream.frames or 0)
        stream_start = stream.start_time
        time_base = stream.time_base
        container_start = container.start_time
        first_pts = frame.pts
    finally:
        container.close()

    index = _build_video_index(path, codec, stream_frames, stream_start, time_base,
                               container_start, first_pts)
    count = len(index[0]) if index is not None else _count_video_frames(path, (H, W))
    return count, H, W, source_fps, image_format, highbit, alpha


def _fast_video_metadata(path):
    import av

    stat = os.stat(path)
    cache_key = (os.path.realpath(path), stat.st_mtime_ns, stat.st_size)
    cached = _LIVE_PROBE_CACHE.get(cache_key)
    if cached is not None:
        _LIVE_PROBE_CACHE.move_to_end(cache_key)
        return cached
    container = av.open(path)
    try:
        stream = container.streams.video[0]
        frame = next(container.decode(stream), None)
        if frame is None:
            raise ValueError("no video frames found: {}".format(path))
        source_fps = float(stream.average_rate or stream.base_rate or stream.guessed_rate or 0)
        if not math.isfinite(source_fps) or source_fps <= 0:
            raise ValueError("source FPS unavailable: {}".format(path))
        duration = (float(stream.duration * stream.time_base) if stream.duration is not None
                    else float(container.duration / av.time_base) if container.duration else 0.0)
        count = int(stream.frames or round(duration * source_fps))
        if count <= 0:
            raise ValueError("source frame count unavailable: {}".format(path))
        width, height = frame.width, frame.height
        if frame.rotation % 180:
            width, height = height, width
        result = (count, width, height, source_fps, stream.codec_context.name)
    finally:
        container.close()
    _LIVE_PROBE_CACHE[cache_key] = result
    while len(_LIVE_PROBE_CACHE) > 16:
        _LIVE_PROBE_CACHE.popitem(last=False)
    return result


def _live_source(source_mode, video_file, path):
    if source_mode == "upload":
        if not video_file:
            raise ValueError("choose a video file")
        source = folder_paths.get_annotated_filepath(video_file)
    elif source_mode == "path":
        source = os.path.abspath(os.path.expanduser((path or "").strip()))
    else:
        raise ValueError("source_mode must be upload or path")
    if not os.path.exists(source):
        raise ValueError("source does not exist: {}".format(source))
    return source


def _live_metadata(data):
    first_frame, last_frame = data["first_frame"], data["last_frame"]
    output_fps = data["output_fps"]
    reverse = data.get("reverse", False)
    preset, multiple = data["preset"], int(data["pad_multiple"])
    if (not isinstance(first_frame, int) or isinstance(first_frame, bool) or first_frame < 0
            or not isinstance(last_frame, int) or isinstance(last_frame, bool) or last_frame < -1):
        raise ValueError("invalid first_frame/last_frame")
    if last_frame != -1 and last_frame < first_frame:
        raise ValueError("last_frame must be -1 or >= first_frame")
    if (not isinstance(output_fps, (int, float)) or isinstance(output_fps, bool)
            or not math.isfinite(output_fps) or output_fps < 0):
        raise ValueError("output_fps must be non-negative and finite")
    if preset not in VIDEO_PRESETS or multiple not in (2, 8, 16, 32, 64):
        raise ValueError("invalid preset or pad_multiple")
    if not isinstance(reverse, bool):
        raise ValueError("reverse must be boolean")

    source = _live_source(data["source_mode"], data.get("video_file", ""), data.get("path", ""))
    if os.path.isdir(source):
        names = _scan_sequence_dir(source)
        image = _load_sequence_image(os.path.join(source, names[0]), np.zeros(3, dtype=np.float32))
        source_count, source_h, source_w, source_fps, kind = len(names), image.shape[0], image.shape[1], None, "sequence"
        preview_url = None
    else:
        if os.path.splitext(source)[1].lower() not in _VIDEO_EXTS:
            raise ValueError("unsupported video extension: {}".format(source))
        source_count, source_w, source_h, source_fps, codec = _fast_video_metadata(source)
        kind, preview_url = "video", _register_video_source(source, codec)

    output_fps = _effective_output_fps(output_fps, source_fps)
    snapped_last = _snap_last_frame(first_frame, last_frame, preset)
    range_first, range_last, selected_count, requested_last, requested_count = _resolve_frame_range(
        source_count, first_frame, snapped_last, preset)
    generated_count = _align_count(requested_count, preset)
    generated_w = _padded_dim(source_w, multiple)[0]
    generated_h = _padded_dim(source_h, multiple)[0]
    source_seconds = None if source_fps is None else source_count / source_fps
    generated_seconds = generated_count / float(output_fps)
    source_fps_text = "n/a (image sequence)" if source_fps is None else "{:.3f}".format(source_fps)
    source_seconds_text = "n/a" if source_seconds is None else "{:.3f}s".format(source_seconds)
    status = (
        "ORIGINAL: {} frames / {} | {}x{} | fps {}\n".format(
            source_count, source_seconds_text, source_w, source_h, source_fps_text)
        + "SELECTED: frames {}-{} | {} source frames | snapped last {}\n".format(
            range_first, range_last, selected_count, requested_last)
        + "GENERATED: {} frames / {:.3f}s | {}x{} | fps {} | {} | {}".format(
            generated_count, generated_seconds, generated_w, generated_h, output_fps, preset,
            "reverse" if reverse else "forward")
    )
    return {
        "status": status, "kind": kind, "preview_url": preview_url,
        "source_count": source_count, "source_fps": source_fps,
        "source_duration": source_seconds, "source_width": source_w, "source_height": source_h,
        "first_frame": range_first, "source_last_frame": range_last,
        "snapped_last_frame": requested_last, "selected_count": selected_count,
        "generated_count": generated_count, "generated_duration": generated_seconds,
        "generated_width": generated_w, "generated_height": generated_h,
        "output_fps": float(output_fps), "preset": preset, "reverse": reverse,
    }


def _atempo_chain(tempo):
    factors = []
    while tempo > 2.0:
        factors.append(2.0)
        tempo /= 2.0
    while tempo < 0.5:
        factors.append(0.5)
        tempo /= 0.5
    if not math.isclose(tempo, 1.0, rel_tol=1e-9):
        factors.append(tempo)
    return ",".join("atempo={:.12g}".format(factor) for factor in factors)


def _silence_audio(duration, sample_rate=44100, channels=2):
    samples = max(0, round(duration * sample_rate))
    return {"waveform": torch.zeros((1, channels, samples), dtype=torch.float32),
            "sample_rate": sample_rate}


def _video_audio_range(path, first_frame, last_frame, source_fps):
    fallback = (first_frame / source_fps, (last_frame - first_frame + 1) / source_fps)
    index = _cached_video_index(path)
    if index is None:
        return fallback
    pts, durations, _codec, _stream_start, time_base, container_start = index
    if first_frame < 0 or last_frame >= len(pts) or container_start is None:
        return fallback
    start = (int(pts[first_frame]) * time_base) - (container_start / 1_000_000.0)
    if last_frame + 1 < len(pts):
        end_pts = int(pts[last_frame + 1])
    elif durations[last_frame] > 0:
        end_pts = int(pts[last_frame]) + int(durations[last_frame])
    else:
        return fallback
    source_duration = (end_pts - int(pts[first_frame])) * time_base
    if not math.isfinite(start) or not math.isfinite(source_duration) or start < 0 or source_duration <= 0:
        return fallback
    return start, source_duration


def _selected_audio(path, start, source_duration, target_duration):
    if not os.path.isfile(path):
        return _silence_audio(target_duration)
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise RuntimeError("ffprobe is required for selected audio output")
    metadata = subprocess.run(
        [ffprobe, "-v", "error", "-select_streams", "a:0", "-show_entries",
         "stream=sample_rate,channels", "-of", "json", path],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if metadata.returncode:
        raise RuntimeError("ffprobe audio metadata probe failed: {}".format(
            metadata.stderr.strip()))
    try:
        streams = json.loads(metadata.stdout).get("streams", [])
    except (json.JSONDecodeError, AttributeError) as error:
        raise RuntimeError("ffprobe returned invalid audio metadata: {}".format(
            metadata.stderr.strip() or error)) from error
    if not streams:
        return _silence_audio(target_duration)
    sample_rate = int(streams[0].get("sample_rate") or 44100)
    channels = int(streams[0].get("channels") or 2)
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is required for selected audio output")
    command = [ffmpeg, "-nostdin", "-loglevel", "error"]
    if start > 0:
        command += ["-ss", "{:.12g}".format(start)]
    command += ["-i", path, "-map", "0:a:0", "-vn"]
    filters = ["aresample=async=1:first_pts=0",
               "atrim=duration={:.12g}".format(source_duration), "asetpts=PTS-STARTPTS"]
    audio_filter = _atempo_chain(source_duration / target_duration)
    if audio_filter:
        filters.append(audio_filter)
    command += ["-af", ",".join(filters)]
    command += ["-f", "f32le", "-acodec", "pcm_f32le",
                "-ar", str(sample_rate), "-ac", str(channels), "-"]
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(command, stdout=output, stderr=subprocess.PIPE)
        if result.returncode:
            raise RuntimeError("ffmpeg audio extraction failed: {}".format(
                result.stderr.decode("utf-8", "replace").strip()))
        output.seek(0)
        samples = np.fromfile(output, dtype="<f4")
    samples = samples[:samples.size // channels * channels]
    waveform = torch.from_numpy(samples.reshape(-1, channels).T.copy()).unsqueeze(0)
    target_samples = max(0, round(target_duration * sample_rate))
    if waveform.shape[-1] < target_samples:
        padded = torch.zeros((1, channels, target_samples), dtype=torch.float32)
        padded[..., :waveform.shape[-1]] = waveform
        waveform = padded
    else:
        waveform = waveform[..., :target_samples]
    return {"waveform": waveform, "sample_rate": sample_rate}


def _allocate_canvas(count_final, Hp, Wp, pad_rgb):
    est_gb = count_final * Hp * Wp * 3 * 4 / (1024.0 ** 3)
    try:
        canvas = np.full((count_final, Hp, Wp, 3), 0.0, dtype=np.float32)
        canvas[:] = pad_rgb
        return canvas
    except (MemoryError, RuntimeError, OSError, ValueError):
        raise RuntimeError(
            "Out of memory: needs ~{:.1f} GB for {} frames @ {}x{} float32 "
            "— reduce frame count or resolution".format(est_gb, count_final, Wp, Hp))


def _sequential_video_frames(path):
    import av
    container = av.open(path)
    try:
        stream = container.streams.video[0]
        for source_index, frame in enumerate(container.decode(stream)):
            yield source_index, frame, stream
    finally:
        container.close()


def _indexed_video_frames(path, first_frame, last_frame, index):
    import av
    pts, _durations, codec, stream_start, _time_base, _container_start = index
    container = av.open(path)
    try:
        stream = container.streams.video[0]
        if (stream.codec_context.name != codec or stream.frames != len(pts)
                or stream.start_time != stream_start):
            raise ValueError("video stream no longer matches its frame index")
        container.seek(int(pts[first_frame]), stream=stream, backward=True, any_frame=False)
        ordinal_by_pts = {int(frame_pts): ordinal for ordinal, frame_pts in enumerate(pts)}
        next_ordinal = first_frame
        for frame in container.decode(stream):
            ordinal = ordinal_by_pts.get(frame.pts)
            if ordinal is None:
                raise ValueError("decoded frame timestamp is missing from the video index")
            if ordinal < first_frame:
                yield ordinal, frame, stream
                continue
            if ordinal > last_frame:
                if next_ordinal <= last_frame:
                    raise ValueError("indexed video range skipped a presentation frame")
                return
            if ordinal != next_ordinal:
                raise ValueError("decoded video frames do not match indexed presentation order")
            next_ordinal += 1
            yield ordinal, frame, stream
        if next_ordinal <= last_frame:
            raise ValueError("indexed video range ended before all selected frames decoded")
    finally:
        container.close()


def _write_video_frames(canvas, frames, first_frame, last_frame, selected_count,
                        before_h, before_w, image_format, highbit, alpha, pad_rgb,
                        reverse, expected_size):
    state = {"image_format": image_format, "highbit": highbit, "alpha": alpha,
             "align_graph": None, "pad_rgb": pad_rgb}
    written = 0
    try:
        for source_index, frame, stream in frames:
            geometry = _frame_geometry(frame)
            if expected_size is None:
                expected_size = geometry
            if geometry != expected_size:
                raise ValueError("video frame dimension mismatch at frame {}".format(source_index))
            if source_index > last_frame:
                break
            if source_index < first_frame:
                continue
            img = _process_video_frame(frame, state, stream)
            if img.shape[:2] != expected_size:
                raise ValueError("video frame dimension mismatch at frame {}".format(source_index))
            destination = selected_count - 1 - written if reverse else written
            canvas[destination, before_h:before_h + img.shape[0],
                   before_w:before_w + img.shape[1], :] = img
            written += 1
    finally:
        close = getattr(frames, "close", None)
        if close is not None:
            close()
    if written != selected_count:
        raise RuntimeError("video frame range decoded {} frames, expected {}".format(
            written, selected_count))
    return written


def _video_decode_fill(path, first_frame, last_frame, selected_count, count_final,
                       Hp, Wp, before_h, before_w, image_format, highbit, alpha, pad_rgb,
                       reverse=False, expected_h=None, expected_w=None):
    canvas = _allocate_canvas(count_final, Hp, Wp, pad_rgb)
    expected_size = (expected_h, expected_w) if expected_h is not None and expected_w is not None else None
    index = _cached_video_index(path)
    if index is not None:
        try:
            _write_video_frames(canvas, _indexed_video_frames(path, first_frame, last_frame, index),
                                first_frame, last_frame, selected_count, before_h, before_w,
                                image_format, highbit, alpha, pad_rgb, reverse, expected_size)
            if selected_count < count_final:
                canvas[selected_count:count_final] = canvas[selected_count - 1]
            return canvas
        except Exception:
            canvas[:] = pad_rgb
    _write_video_frames(canvas, _sequential_video_frames(path), first_frame, last_frame,
                        selected_count, before_h, before_w, image_format, highbit, alpha,
                        pad_rgb, reverse, expected_size)
    if selected_count < count_final:
        canvas[selected_count:count_final] = canvas[selected_count - 1]
    return canvas


def _sequence_decode_fill(names, base, count_final, Hp, Wp, before_h, before_w, pad_rgb, reverse=False):
    canvas = _allocate_canvas(count_final, Hp, Wp, pad_rgb)
    selected_count = len(names)
    for idx, name in enumerate(names):
        img = _load_sequence_image(os.path.join(base, name), pad_rgb)
        h, w = img.shape[0], img.shape[1]
        destination = selected_count - 1 - idx if reverse else idx
        canvas[destination, before_h:before_h + h, before_w:before_w + w, :] = img
    if selected_count < count_final and selected_count > 0:
        canvas[selected_count:count_final] = canvas[selected_count - 1]
    return canvas


# ---------------------------------------------------------------------------
# node
# ---------------------------------------------------------------------------

class MediaLoadVideoSequence(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        input_dir = folder_paths.get_input_directory()
        files = [f for f in os.listdir(input_dir) if os.path.isfile(os.path.join(input_dir, f))]
        files = folder_paths.filter_files_content_types(files, ["video"])
        return io.Schema(
            node_id="MediaLoadVideoSequence",
            display_name="Load Video/Sequence",
            category="media",
            inputs=[
                io.Combo.Input("source_mode", options=["upload", "path"]),
                io.Combo.Input("video_file", options=sorted(files)),
                io.String.Input("path"),
                io.Int.Input("first_frame", default=0, min=0, max=2147483647),
                io.Int.Input("last_frame", default=-1, min=-1, max=2147483647),
                io.Float.Input("output_fps", default=0.0, min=0.0, max=240.0,
                               tooltip="0 uses the source video FPS or 25 FPS for an image sequence."),
                io.Combo.Input("preset", options=list(VIDEO_PRESETS)),
                io.Combo.Input("pad_multiple", options=["2", "8", "16", "32", "64"]),
                io.Color.Input("pad_color", default="#000000"),
                io.Boolean.Input("reverse", default=False),
            ],
            outputs=[
                io.Image.Output(),
                io.Float.Output("fps"),
                io.Int.Output("frame_count"),
                io.Int.Output("width"),
                io.Int.Output("height"),
                io.Audio.Output("audio"),
            ],
        )

    @classmethod
    def execute(cls, source_mode, video_file, path, first_frame, last_frame,
                output_fps, preset, pad_multiple, pad_color, reverse=False):
        pad_color = _normalize_pad_color(pad_color)
        pad_rgb = _hex_to_rgb01(pad_color)
        m = int(pad_multiple)
        names = None

        if source_mode == "upload":
            src_path = folder_paths.get_annotated_filepath(video_file)
            kind = "video"
            count, H, W, source_fps, image_format, highbit, alpha = _video_probe(src_path, pad_rgb)
        else:
            src_path = path
            if os.path.isdir(src_path):
                kind = "sequence"
                names = sorted(_scan_sequence_dir(src_path), key=_natural_key)
                (H, W, _c) = _probe_sequence_uniform(names, src_path)
                count = len(names)
                source_fps = None
                image_format = highbit = alpha = None
            else:
                kind = "video"
                count, H, W, source_fps, image_format, highbit, alpha = _video_probe(src_path, pad_rgb)

        fps_out = _effective_output_fps(float(output_fps), source_fps)
        source_count = count
        snapped_last = _snap_last_frame(first_frame, last_frame, preset)
        range_first, range_last, selected_count, requested_last, requested_count = _resolve_frame_range(
            source_count, first_frame, snapped_last, preset)
        count_final = _align_count(requested_count, preset)
        Wp, before_w, after_w = _padded_dim(W, m)
        Hp, before_h, after_h = _padded_dim(H, m)

        if kind == "video":
            canvas = _video_decode_fill(src_path, range_first, range_last, selected_count,
                                        count_final, Hp, Wp, before_h, before_w,
                                        image_format, highbit, alpha, pad_rgb, reverse,
                                        expected_h=H, expected_w=W)
        else:
            selected_names = names[range_first:range_last + 1]
            canvas = _sequence_decode_fill(selected_names, src_path, count_final, Hp, Wp,
                                           before_h, before_w, pad_rgb, reverse)

        preview_url = None
        target_duration = count_final / fps_out
        if kind == "video" and not reverse:
            audio_start, audio_source_duration = _video_audio_range(
                src_path, range_first, range_last, source_fps)
            audio = _selected_audio(src_path, audio_start, audio_source_duration, target_duration)
        else:
            audio = _silence_audio(target_duration)
        image = torch.from_numpy(canvas)
        src_fps_str = "n/a" if source_fps is None else "{:.3f}".format(source_fps)
        source_seconds = "n/a" if not source_fps else "{:.3f}s".format(source_count / source_fps)
        generated_seconds = "{:.3f}s".format(count_final / fps_out)
        status = (
            "source: {} {}\n".format(kind, os.path.basename(src_path))
            + "original duration: {} frames / {} @ {}x{} (fps: {})\n".format(
                source_count, source_seconds, W, H, src_fps_str)
            + "selected source range: {}-{} ({} frames)\n".format(range_first, range_last, selected_count)
            + "snapped last frame: {}\n".format(requested_last)
            + "generated duration: {} frames ({}, {}) / {} @ {}x{} | output fps: {}".format(
                count_final, preset, "reverse" if reverse else "forward", generated_seconds, Wp, Hp, fps_out)
        )
        range_info = {
            "source_fps": source_fps,
            "source_count": int(source_count),
            "first_frame": int(range_first),
            "source_last_frame": int(range_last),
            "snapped_last_frame": int(requested_last),
            "selected_count": int(selected_count),
            "generated_count": int(count_final),
            "output_fps": fps_out,
            "preview_url": preview_url,
            "reverse": bool(reverse),
        }
        return io.NodeOutput(image, fps_out, int(count_final), int(Wp), int(Hp), audio,
                             ui={"text": (status,), "media_range": (range_info,)})

    @classmethod
    def fingerprint_inputs(cls, source_mode, video_file, path, first_frame, last_frame,
                           output_fps, preset, pad_multiple, pad_color, reverse=False):
        pad_color = _normalize_pad_color(pad_color)
        h = hashlib.sha256()
        h.update(str(source_mode).encode("utf-8"))
        h.update(str(preset).encode("utf-8"))
        h.update(str(pad_multiple).encode("utf-8"))
        h.update(str(pad_color).encode("utf-8"))
        h.update(str(first_frame).encode("utf-8"))
        h.update(str(last_frame).encode("utf-8"))
        h.update(str(output_fps).encode("utf-8"))
        h.update(str(reverse).encode("utf-8"))
        if source_mode == "upload":
            fp = folder_paths.get_annotated_filepath(video_file)
            h.update(b"\x00"); h.update(fp.encode("utf-8"))
            if os.path.exists(fp):
                st = os.stat(fp)
                h.update(str(st.st_mtime).encode("utf-8"))
                h.update(str(st.st_size).encode("utf-8"))
        else:
            h.update(b"\x00"); h.update((path or "").encode("utf-8"))
            if os.path.isdir(path):
                for name in sorted(_scan_sequence_dir(path), key=_natural_key):
                    st = os.stat(os.path.join(path, name))
                    h.update(name.encode("utf-8"))
                    h.update(str(st.st_mtime).encode("utf-8"))
                    h.update(str(st.st_size).encode("utf-8"))
            elif os.path.exists(path):
                st = os.stat(path)
                h.update(str(st.st_mtime).encode("utf-8"))
                h.update(str(st.st_size).encode("utf-8"))
        return h.hexdigest()

    @classmethod
    def validate_inputs(cls, source_mode, video_file, path, first_frame, last_frame,
                        output_fps, preset, pad_multiple, pad_color, reverse=False):
        pad_color = _normalize_pad_color(pad_color)
        if (not isinstance(first_frame, int) or isinstance(first_frame, bool) or first_frame < 0):
            return "first_frame must be a non-negative integer"
        if (not isinstance(last_frame, int) or isinstance(last_frame, bool) or last_frame < -1):
            return "last_frame must be -1 or a non-negative integer"
        if last_frame != -1 and last_frame < first_frame:
            return "last_frame must be -1 or greater than or equal to first_frame"
        if (not isinstance(output_fps, (int, float)) or isinstance(output_fps, bool)
                or not math.isfinite(output_fps) or output_fps < 0):
            return "output_fps must be a non-negative finite number"
        if not _HEX_RE.match(pad_color or ""):
            return "pad_color must be #RRGGBB hex (got {!r})".format(pad_color)
        if not isinstance(reverse, bool):
            return "reverse must be boolean"
        if source_mode == "upload":
            input_dir = folder_paths.get_input_directory()
            vids = [f for f in os.listdir(input_dir) if os.path.isfile(os.path.join(input_dir, f))]
            vids = folder_paths.filter_files_content_types(vids, ["video"])
            if not vids:
                return "no video files in input directory — upload a file or switch source_mode to path"
            if not folder_paths.exists_annotated_filepath(video_file or ""):
                return "Invalid video file: {}".format(video_file)
            return True
        if source_mode == "path":
            if not os.path.exists(path or ""):
                return "path does not exist: {}".format(path)
            if os.path.isfile(path):
                ext = os.path.splitext(path)[1].lower()
                if ext not in _VIDEO_EXTS:
                    return "video path must be .mov or .mp4 (got {})".format(ext)
                try:
                    import av
                    c = av.open(path)
                    _ = c.streams.video[0]
                    c.close()
                except Exception as e:
                    return "video not decodable: {}".format(e)
                return True
            if os.path.isdir(path):
                names = sorted(_scan_sequence_dir(path), key=_natural_key)
                if not names:
                    return "no image sequence files (.png/.tif/.tiff/.exr) in directory"
                exts = {os.path.splitext(n)[1].lower() for n in names}
                if len(exts) > 1:
                    return "mixed image extensions in sequence: {}".format(sorted(exts))
                try:
                    _probe_sequence_uniform(names, path)
                    snapped_last = _snap_last_frame(first_frame, last_frame, preset)
                    _resolve_frame_range(len(names), first_frame, snapped_last, preset)
                except ValueError as e:
                    return str(e)
                return True
            return "path is neither a file nor a directory: {}".format(path)
        return "invalid source_mode: {}".format(source_mode)


class MediaLoaderExtension(ComfyExtension):
    async def get_node_list(self):
        return [MediaLoadVideoSequence, MediaVideoViewer]


async def comfy_entrypoint() -> MediaLoaderExtension:
    return MediaLoaderExtension()
