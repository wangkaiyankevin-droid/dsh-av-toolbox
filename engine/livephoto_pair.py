"""Local Apple Live Photo pairing; never imports files into the Photos library."""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import re
import threading
import uuid

ROOT = Path(__file__).resolve().parent
_compile_lock = threading.Lock()


def _number(params: dict, name: str, default: float) -> float:
    try:
        value = float(params.get(name, default))
    except (ValueError, TypeError):
        raise ValueError(f"{name} 必须是有效数字") from None
    if not math.isfinite(value):
        raise ValueError(f"{name} 必须是有效数字")
    return value


def _native(ctx) -> Path:
    source = ROOT / "native" / "livephoto.swift"
    binary = ROOT / "runtime" / "native" / "livephoto"
    if not Path("/usr/bin/swiftc").exists():
        raise RuntimeError("此功能需要 macOS 和已安装的 Swift 命令行工具")
    with _compile_lock:
        ctx.check_cancelled()
        if not binary.exists() or binary.stat().st_mtime < source.stat().st_mtime:
            binary.parent.mkdir(parents=True, exist_ok=True)
            temporary = binary.with_name("livephoto-building-" + uuid.uuid4().hex)
            try:
                ctx.report(None, "首次使用，正在准备 Live Photo 本地组件")
                result = ctx.run([
                    "/usr/bin/swiftc", "-O", "-swift-version", "5",
                    str(source), "-o", str(temporary),
                ], timeout=180)
                if result.returncode:
                    raise RuntimeError("Live Photo 组件编译失败：" + (result.stderr or "")[-1200:])
                os.replace(temporary, binary)
            finally:
                temporary.unlink(missing_ok=True)
    return binary


def convert_livephoto(input_path: Path, output_dir: Path, params: dict, ctx) -> list[Path]:
    """Create a JPEG/MOV pair and verify its native metadata.

    The returned pair has been structurally checked. Recognition/import by the
    Photos app or a specific iPhone remains a separate device-level check.
    """
    start = _number(params, "start", 0)
    duration = _number(params, "duration", 3)
    key_time = _number(params, "key_time", duration / 2)
    if start < 0 or not 0 < duration <= 10:
        raise ValueError("开始时间不能为负，实况片段时长需大于 0 且不超过 10 秒")
    if key_time < 0 or key_time >= duration:
        raise ValueError("封面时间必须位于截取后的片段内")
    input_path, output_dir = Path(input_path), Path(output_dir)
    if not input_path.is_file():
        raise ValueError("找不到输入视频")
    output_dir.mkdir(parents=True, exist_ok=True)
    work = output_dir / ".work" / ("livephoto-" + uuid.uuid4().hex)
    work.mkdir(parents=True)
    native = _native(ctx)
    stem = re.sub(r'[\x00-\x1f<>:"/\\|?*]', "_", input_path.stem).strip(" .")[:100] or "LivePhoto"
    stem += "_Live"
    photo = output_dir / (stem + ".JPG")
    movie = output_dir / (stem + ".MOV")
    suffix = 1
    while photo.exists() or movie.exists():
        photo = output_dir / f"{stem}_{suffix}.JPG"
        movie = output_dir / f"{stem}_{suffix}.MOV"
        suffix += 1
    prepared = work / "clip.mp4"
    cover = work / "cover.jpg"
    ctx.report(10, "正在截取视频片段")
    result = ctx.run([
        str(ctx.ffmpeg), "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-ss", str(start), "-i", str(input_path), "-t", str(duration),
        "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=30",
        "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
        "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", str(prepared),
    ], timeout=300)
    if result.returncode or not prepared.is_file() or prepared.stat().st_size < 512:
        raise ValueError("无法截取视频，请检查文件是否可播放及开始时间是否超出视频")
    ctx.check_cancelled()
    ctx.report(45, "正在提取封面")
    result = ctx.run([
        str(ctx.ffmpeg), "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-ss", str(key_time), "-i", str(prepared), "-frames:v", "1", "-q:v", "2", str(cover),
    ], timeout=90)
    if result.returncode or not cover.is_file():
        raise ValueError("封面时间超出实际截取的视频，请缩短片段或调整封面时间")
    ctx.report(65, "正在生成实况照片配对信息")
    try:
        result = ctx.run([
            str(native), "create", str(cover), str(prepared), str(photo), str(movie),
            str(uuid.uuid4()).upper(), str(key_time),
        ], timeout=180)
        if result.returncode:
            raise RuntimeError("Live Photo 生成失败：" + (result.stderr or "")[-600:])
        metadata = json.loads(result.stdout)
        if not metadata.get("identifiers_match") or len(metadata.get("still_image_times", [])) != 1:
            raise RuntimeError("Live Photo 配对信息校验未通过")
        actual = metadata["still_image_times"][0]
        if abs(actual - key_time) > 1 / 30 + 0.002 or metadata.get("video_tracks") != 1:
            raise RuntimeError("Live Photo 封面时间校验未通过")
        (work / "verification.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2))
        ctx.check_cancelled()
        ctx.report(100, "已生成 JPEG 和 MOV 配对文件")
        return [photo, movie]
    except Exception:
        photo.unlink(missing_ok=True)
        movie.unlink(missing_ok=True)
        raise
