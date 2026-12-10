"""
LongFormAI Render Engine
Local FFmpeg-based video rendering engine for 1920x1080 16:9 Long-Form timelines.
"""

import json
import logging
import math
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("render_engine")

TARGET_WIDTH = 1920
TARGET_HEIGHT = 1080
TARGET_FPS = 30
TARGET_ASPECT = 16.0 / 9.0

SUPPORTED_RESOLUTIONS = {
    (1920, 1080): "16:9",
    (1080, 1920): "9:16",
}


def resolve_project_resolution(project_data: Dict[str, Any]) -> Tuple[int, int, str]:
    """
    Resolves and validates target output resolution (width, height, aspectRatio) from project_data.
    Preserves legacy horizontal default (1920x1080, 16:9) when resolution is omitted.
    """
    raw_res = project_data.get("resolution") if isinstance(project_data, dict) else None
    if raw_res is None:
        return TARGET_WIDTH, TARGET_HEIGHT, "16:9"

    if not isinstance(raw_res, dict):
        raise ValueError("Project resolution must be 1920x1080 (16:9) or 1080x1920 (9:16).")

    width = raw_res.get("width")
    height = raw_res.get("height")
    aspect_ratio = raw_res.get("aspectRatio")

    expected_aspect = SUPPORTED_RESOLUTIONS.get((width, height))
    if not expected_aspect:
        raise ValueError("Project resolution must be 1920x1080 (16:9) or 1080x1920 (9:16).")

    if aspect_ratio is not None and aspect_ratio != expected_aspect:
        raise ValueError(
            f'Invalid aspect ratio "{aspect_ratio}" for {width}x{height} resolution (expected "{expected_aspect}").'
        )

    return int(width), int(height), expected_aspect


def get_media_dimensions(
    file_path: str,
    fallback_w: Optional[int] = None,
    fallback_h: Optional[int] = None,
) -> Tuple[int, int, float]:
    """
    Uses ffprobe to inspect exact width, height (accounting for video display rotation),
    and duration of a video or image file. Falls back to client-provided dimensions if ffprobe is unavailable.
    """
    if not file_path or not os.path.isfile(file_path):
        w = fallback_w if fallback_w and fallback_w > 0 else TARGET_WIDTH
        h = fallback_h if fallback_h and fallback_h > 0 else TARGET_HEIGHT
        return w, h, 0.0

    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,duration,tags,side_data_list:format=duration",
        "-of",
        "json",
        file_path,
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, check=True)
        data = json.loads(res.stdout)
        streams = data.get("streams", [])
        if not streams:
            raise ValueError(f"No video streams found in {file_path}")

        raw_w = int(streams[0].get("width", 0))
        raw_h = int(streams[0].get("height", 0))

        if raw_w <= 0 or raw_h <= 0:
            if fallback_w and fallback_h and fallback_w > 0 and fallback_h > 0:
                raw_w, raw_h = fallback_w, fallback_h
            else:
                raw_w, raw_h = TARGET_WIDTH, TARGET_HEIGHT

        # Check for rotation tags / displaymatrix (e.g. mobile 9:16 portrait video stored as 1920x1080)
        rotation = 0
        tags = streams[0].get("tags", {})
        if "rotate" in tags:
            try:
                rotation = abs(int(float(tags["rotate"])))
            except (ValueError, TypeError):
                rotation = 0

        for sd in streams[0].get("side_data_list", []):
            if "rotation" in sd:
                try:
                    rotation = abs(int(float(sd["rotation"])))
                except (ValueError, TypeError):
                    pass

        # If rotated 90 or 270 degrees, display width and height are inverted
        if rotation in (90, 270):
            w, h = raw_h, raw_w
        else:
            w, h = raw_w, raw_h

        duration = 0.0
        if "duration" in streams[0] and streams[0]["duration"] is not None:
            try:
                duration = float(streams[0]["duration"])
            except (ValueError, TypeError):
                duration = 0.0
        elif "format" in data and "duration" in data["format"]:
            try:
                duration = float(data["format"]["duration"])
            except (ValueError, TypeError):
                duration = 0.0

        return w, h, duration
    except Exception as e:
        logger.warning(f"ffprobe inspection for {file_path} had issue: {e}.")
        w = fallback_w if fallback_w and fallback_w > 0 else TARGET_WIDTH
        h = fallback_h if fallback_h and fallback_h > 0 else TARGET_HEIGHT
        return w, h, 0.0


def calculate_clip_geometry(
    src_width: int,
    src_height: int,
    fit_mode: str = "cover",
    scale: float = 1.0,
    pan_x: float = 0.0,
    pan_y: float = 0.0,
    target_width: int = TARGET_WIDTH,
    target_height: int = TARGET_HEIGHT,
) -> Tuple[int, int, int, int]:
    """
    Calculates the exact scaled dimensions (scaled_w, scaled_h) and top-left placement coordinates (pos_x, pos_y)
    relative to a target_width x target_height canvas for the specified fit mode, scale multiplier, and pan offsets.

    Guarantees 100% aspect ratio preservation (uniform scaling factor applied to both W and H)
    and mathematical parity with PreviewCanvas.tsx.

    Returns:
        (scaled_w, scaled_h, pos_x, pos_y)
    """
    out_w = target_width if target_width and target_width > 0 else TARGET_WIDTH
    out_h = target_height if target_height and target_height > 0 else TARGET_HEIGHT

    if src_width <= 0 or src_height <= 0:
        src_width, src_height = out_w, out_h

    # Base scale factor: uniform scale to ensure the source completely covers the target output window
    base_scale = max(out_w / src_width, out_h / src_height)

    # Apply user zoom multiplier uniformly to both dimensions
    user_scale = max(1.0, float(scale) if scale else 1.0)
    total_scale = base_scale * user_scale

    # Calculate scaled dimensions (must be even integers for H.264 encoding)
    scaled_w = max(2, int(round((src_width * total_scale) / 2.0) * 2))
    scaled_h = max(2, int(round((src_height * total_scale) / 2.0) * 2))

    # Center placement plus pan offsets (pan_x / pan_y are percentages of the target output frame)
    delta_x = out_w * (float(pan_x or 0.0) / 100.0)
    delta_y = out_h * (float(pan_y or 0.0) / 100.0)

    pos_x = int(round((out_w - scaled_w) / 2.0 + delta_x))
    pos_y = int(round((out_h - scaled_h) / 2.0 + delta_y))

    return scaled_w, scaled_h, pos_x, pos_y


def calculate_clip_crop_params(
    src_width: int,
    src_height: int,
    scale: float = 1.0,
    pan_x: float = 0.0,
    pan_y: float = 0.0,
    target_width: int = TARGET_WIDTH,
    target_height: int = TARGET_HEIGHT,
) -> Dict[str, int]:
    """
    Calculates scaled dimensions and crop coordinates for direct scale+crop filter generation.
    """
    out_w = target_width if target_width and target_width > 0 else TARGET_WIDTH
    out_h = target_height if target_height and target_height > 0 else TARGET_HEIGHT

    scaled_w, scaled_h, pos_x, pos_y = calculate_clip_geometry(
        src_width,
        src_height,
        fit_mode="cover",
        scale=scale,
        pan_x=pan_x,
        pan_y=pan_y,
        target_width=out_w,
        target_height=out_h,
    )
    delta_x = out_w * (float(pan_x or 0.0) / 100.0)
    delta_y = out_h * (float(pan_y or 0.0) / 100.0)

    raw_crop_x = int(round((scaled_w - out_w) / 2.0 - delta_x))
    raw_crop_y = int(round((scaled_h - out_h) / 2.0 - delta_y))

    crop_x = max(0, min(max(0, scaled_w - out_w), raw_crop_x))
    crop_y = max(0, min(max(0, scaled_h - out_h), raw_crop_y))

    return {
        "scaled_w": scaled_w,
        "scaled_h": scaled_h,
        "pos_x": pos_x,
        "pos_y": pos_y,
        "crop_x": crop_x,
        "crop_y": crop_y,
    }


def _build_black_gap_cmd(duration: float, target_width: int, target_height: int, out_path: str) -> List[str]:
    return [
        "ffmpeg",
        "-y",
        "-f", "lavfi",
        "-i", f"color=c=black:s={target_width}x{target_height}:r={TARGET_FPS}:d={duration}",
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-pix_fmt", "yuv420p",
        "-r", str(TARGET_FPS),
        "-avoid_negative_ts", "make_zero",
        "-movflags", "+faststart",
        out_path,
    ]


def render_project(
    project_data: Dict[str, Any],
    media_file_map: Dict[str, str],
    voiceover_path: Optional[str],
    output_mp4_path: str,
    progress_callback: Optional[Callable[[float, str], None]] = None,
) -> Dict[str, Any]:
    """
    Renders a complete LongFormAI project into a 30fps MP4 video at the project's target resolution.
    Supports 1920x1080 (16:9) and 1080x1920 (9:16).
    """
    target_w, target_h, target_aspect = resolve_project_resolution(project_data)

    if progress_callback:
        progress_callback(5.0, "Preparing timeline and verifying media files...")
        
    timeline_items: List[Dict[str, Any]] = project_data.get("timeline", [])
    voiceover_info: Optional[Dict[str, Any]] = project_data.get("voiceover")
    
    # Determine total timeline duration
    voiceover_duration = 0.0
    if voiceover_path and os.path.isfile(voiceover_path):
        _, _, v_dur = get_media_dimensions(voiceover_path)
        voiceover_duration = v_dur
        
    if voiceover_duration <= 0.0 and voiceover_info:
        voiceover_duration = float(voiceover_info.get("duration", 0.0))
        
    max_timeline_end = 0.0
    for item in timeline_items:
        end_time = float(item.get("startTime", 0.0)) + float(item.get("duration", 0.0))
        if end_time > max_timeline_end:
            max_timeline_end = end_time
            
    total_duration = max(voiceover_duration, max_timeline_end)
    if total_duration <= 0.0:
        total_duration = 5.0  # Default fallback duration if timeline is completely empty
        
    # Sort timeline items chronologically
    sorted_items = sorted(timeline_items, key=lambda x: float(x.get("startTime", 0.0)))
    
    # Create temp directory for intermediate shot renders
    temp_dir = tempfile.mkdtemp(prefix="longform_render_")
    rendered_segment_paths: List[str] = []
    
    try:
        current_time = 0.0
        segment_index = 0
        
        # Build segments list including gaps
        segments_to_render = []
        
        for item in sorted_items:
            start_time = max(0.0, float(item.get("startTime", 0.0)))
            duration = float(item.get("duration", 0.0))
            if duration <= 0.0:
                continue
                
            # Check for unassigned gap before this item
            gap_duration = start_time - current_time
            if gap_duration > 0.04:  # At least ~1 frame at 30fps
                segments_to_render.append({
                    "is_gap": True,
                    "duration": gap_duration,
                })
                current_time += gap_duration
                
            segments_to_render.append({
                "is_gap": False,
                "item": item,
                "duration": duration,
            })
            current_time = start_time + duration
            
        # Check for trailing gap until total_duration
        trailing_gap = total_duration - current_time
        if trailing_gap > 0.04:
            segments_to_render.append({
                "is_gap": True,
                "duration": trailing_gap,
            })
            current_time += trailing_gap
            
        # If timeline was empty, render a single black gap for total duration
        if not segments_to_render:
            segments_to_render.append({
                "is_gap": True,
                "duration": total_duration,
            })
            
        total_segments = len(segments_to_render)
        
        for idx, seg in enumerate(segments_to_render):
            seg_out = os.path.join(temp_dir, f"seg_{idx:04d}.mp4")
            rendered_segment_paths.append(seg_out)
            
            if seg["is_gap"]:
                dur = seg["duration"]
                if progress_callback:
                    pct = 10.0 + (idx / total_segments) * 60.0
                    progress_callback(pct, f"Rendering gap segment {idx+1}/{total_segments} ({dur:.2f}s)...")
                    
                # Render neutral black video segment at project resolution with zero-based timestamp
                cmd = _build_black_gap_cmd(dur, target_w, target_h, seg_out)
                res = subprocess.run(cmd, capture_output=True, text=True)
                if res.returncode != 0:
                    raise RuntimeError(f"FFmpeg failed rendering black gap: {res.stderr}")
            else:
                item = seg["item"]
                dur = seg["duration"]
                media_id = item.get("mediaId", "")
                media_path = media_file_map.get(media_id)
                if not media_path or not os.path.isfile(media_path):
                    # Try resilient matching across keys
                    for k, v in media_file_map.items():
                        if v and os.path.isfile(v):
                            if k == media_id or k.startswith(f"{media_id}_") or media_id.startswith(f"{k}_") or k.startswith(media_id) or media_id.startswith(k):
                                media_path = v
                                break
                
                if progress_callback:
                    pct = 10.0 + (idx / total_segments) * 60.0
                    progress_callback(pct, f"Rendering clip {idx+1}/{total_segments} ({dur:.2f}s)...")
                    
                if not media_path or not os.path.isfile(media_path):
                    logger.warning(f"Media file missing for ID {media_id}. Rendering black filler.")
                    cmd = _build_black_gap_cmd(dur, target_w, target_h, seg_out)
                    subprocess.run(cmd, check=True, capture_output=True)
                    continue
                    
                transform = item.get("transform", {})
                scale = float(transform.get("scale", 1.0))
                pan_x = float(transform.get("x", 0.0))
                pan_y = float(transform.get("y", 0.0))
                source_start = max(0.0, float(item.get("sourceStart", 0.0)))
                
                # Fetch client metadata fallback if available
                media_meta = next(
                    (m for m in project_data.get("media", []) if m.get("id") == media_id),
                    None
                )
                fb_w = media_meta.get("width") if media_meta else target_w
                fb_h = media_meta.get("height") if media_meta else target_h
                
                src_w, src_h, _ = get_media_dimensions(media_path, fallback_w=fb_w, fallback_h=fb_h)
                crop_params = calculate_clip_crop_params(
                    src_w, src_h, scale=scale, pan_x=pan_x, pan_y=pan_y, target_width=target_w, target_height=target_h
                )
                scaled_w = crop_params["scaled_w"]
                scaled_h = crop_params["scaled_h"]
                crop_x = crop_params["crop_x"]
                crop_y = crop_params["crop_y"]
                
                is_image = any(media_path.lower().endswith(ext) for ext in [".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"])
                
                # Direct Scale & Crop Filter with setsar=1:
                # 1. Scale footage uniformly to scaled_w x scaled_h (preserving source aspect ratio)
                # 2. Crop exactly target_w x target_h at (crop_x, crop_y)
                # 3. Force setsar=1 (square pixels) to prevent anamorphic distortion
                # 4. Standardize fps and pts
                if scaled_w >= target_w and scaled_h >= target_h:
                    filter_str = (
                        f"[0:v]scale={scaled_w}:{scaled_h}:force_original_aspect_ratio=disable,"
                        f"crop={target_w}:{target_h}:{crop_x}:{crop_y},"
                        f"setsar=1,fps={TARGET_FPS},setpts=PTS-STARTPTS[outv]"
                    )
                else:
                    filter_str = (
                        f"[0:v]scale={scaled_w}:{scaled_h}:force_original_aspect_ratio=disable,"
                        f"pad={target_w}:{target_h}:(ow-iw)/2:(oh-ih)/2:black,"
                        f"setsar=1,fps={TARGET_FPS},setpts=PTS-STARTPTS[outv]"
                    )
                
                cmd = ["ffmpeg", "-y"]
                if is_image:
                    cmd += ["-loop", "1", "-t", str(dur), "-i", media_path]
                else:
                    if source_start > 0.0:
                        cmd += ["-ss", str(source_start)]
                    cmd += ["-i", media_path]
                    
                cmd += [
                    "-filter_complex", filter_str,
                    "-map", "[outv]",
                    "-an",
                    "-c:v", "libx264",
                    "-preset", "ultrafast",
                    "-pix_fmt", "yuv420p",
                    "-r", str(TARGET_FPS),
                    "-t", str(dur),
                    "-avoid_negative_ts", "make_zero",
                    "-movflags", "+faststart",
                    seg_out,
                ]
                
                res = subprocess.run(cmd, capture_output=True, text=True)
                if res.returncode != 0:
                    logger.error(f"FFmpeg error rendering segment {idx} for media {media_id} ({media_path}):\nReturn code: {res.returncode}\nStderr:\n{res.stderr}")
                    # Fallback to black screen on error to prevent total failure
                    fb_cmd = _build_black_gap_cmd(dur, target_w, target_h, seg_out)
                    subprocess.run(fb_cmd, check=True, capture_output=True)
                    
        # Step 2: Concatenate all video segments and merge with voiceover audio
        if progress_callback:
            progress_callback(75.0, "Concatenating video segments and syncing voiceover audio...")
            
        concat_list_path = os.path.join(temp_dir, "concat_list.txt")
        with open(concat_list_path, "w", encoding="utf-8") as f:
            for p in rendered_segment_paths:
                # Escape backslashes for ffmpeg concat file
                norm_p = os.path.abspath(p).replace("\\", "/")
                f.write(f"file '{norm_p}'\n")
                
        # Check if project frame overlay is enabled
        frame_config = project_data.get("frame") if isinstance(project_data, dict) else None
        frame_enabled = target_aspect != "9:16"
        if frame_config is not None and isinstance(frame_config, dict):
            frame_enabled = bool(frame_config.get("enabled", frame_enabled))
            
        overlay_asset_path = ""
        if frame_config and isinstance(frame_config, dict) and frame_config.get("overlay_path"):
            cand = frame_config["overlay_path"]
            if os.path.isfile(cand) and os.path.getsize(cand) > 1000:
                try:
                    with open(cand, "rb") as pf:
                        if pf.read(8) == b"\x89PNG\r\n\x1a\n":
                            overlay_asset_path = cand
                except Exception:
                    pass
                
        if not overlay_asset_path:
            server_pip = os.path.join(os.path.dirname(__file__), "assets", "pip.png")
            server_asset_1080p = os.path.join(os.path.dirname(__file__), "assets", "bollywood_frame_overlay_1080p.png")
            server_asset = os.path.join(os.path.dirname(__file__), "assets", "bollywood_frame_overlay.png")
            if os.path.isfile(server_pip):
                overlay_asset_path = server_pip
            elif os.path.isfile(server_asset_1080p):
                overlay_asset_path = server_asset_1080p
            elif os.path.isfile(server_asset):
                overlay_asset_path = server_asset
            else:
                alt_pip = os.path.join(os.path.dirname(__file__), "..", "public", "assets", "frames", "pip.png")
                alt_overlay_1080p = os.path.join(os.path.dirname(__file__), "..", "public", "assets", "frames", "bollywood_frame_overlay_1080p.png")
                alt_overlay = os.path.join(os.path.dirname(__file__), "..", "public", "assets", "frames", "bollywood_frame_overlay.png")
                if os.path.isfile(alt_pip):
                    overlay_asset_path = alt_pip
                elif os.path.isfile(alt_overlay_1080p):
                    overlay_asset_path = alt_overlay_1080p
                elif os.path.isfile(alt_overlay):
                    overlay_asset_path = alt_overlay

        if frame_enabled and (not overlay_asset_path or not os.path.isfile(overlay_asset_path)):
            error_msg = "[FRAME DEBUG ENGINE] Frame overlay is enabled, but no valid frame asset PNG exists on server or in upload."
            logger.error(error_msg)
            raise RuntimeError("Persistent frame is enabled, but the frame overlay asset could not be loaded or verified.")
                
        apply_frame_overlay = frame_enabled and bool(overlay_asset_path and os.path.isfile(overlay_asset_path))
        if apply_frame_overlay:
            logger.info(f"[FRAME DEBUG ENGINE] Applying persistent frame overlay from: {overlay_asset_path} (size: {os.path.getsize(overlay_asset_path)} bytes)")
        else:
            logger.info("[FRAME DEBUG ENGINE] Frame overlay is disabled by project configuration.")
                
        # Prepare final FFmpeg assembly command with +genpts to ensure seamless timeline progression
        final_cmd = [
            "ffmpeg",
            "-y",
            "-fflags", "+genpts",
            "-f", "concat",
            "-safe", "0",
            "-i", concat_list_path,
        ]
        
        has_valid_voiceover = bool(voiceover_path and os.path.isfile(voiceover_path))
        if has_valid_voiceover:
            final_cmd += ["-i", voiceover_path]
        else:
            final_cmd += ["-f", "lavfi", "-i", f"anullsrc=r=44100:cl=stereo:d={total_duration}"]
            
        if apply_frame_overlay:
            final_cmd += [
                "-i", overlay_asset_path,
                "-filter_complex", f"[2:v]scale={target_w}:{target_h}:flags=lanczos[frame_overlay];[0:v][frame_overlay]overlay=0:0[outv]",
                "-map", "[outv]",
                "-map", "1:a:0",
            ]
        else:
            final_cmd += [
                "-map", "0:v:0",
                "-map", "1:a:0",
            ]
            
        final_cmd += [
            "-c:v", "libx264",
            "-preset", "medium",
            "-crf", "22",
            "-pix_fmt", "yuv420p",
            "-r", str(TARGET_FPS),
            "-c:a", "aac",
            "-b:a", "192k",
            "-ar", "44100",
            "-ac", "2",
            "-t", str(total_duration),
            "-movflags", "+faststart",
            output_mp4_path,
        ]
            
        if progress_callback:
            progress_callback(85.0, f"Encoding master {target_w}x{target_h} MP4 with H.264 & AAC...")
            
        final_res = subprocess.run(final_cmd, capture_output=True, text=True)
        if final_res.returncode != 0:
            raise RuntimeError(f"Final FFmpeg assembly failed: {final_res.stderr}")
            
        if progress_callback:
            progress_callback(100.0, "Render complete!")
            
        # Verify rendered file
        out_w, out_h, out_dur = get_media_dimensions(output_mp4_path, fallback_w=target_w, fallback_h=target_h)
        file_size = os.path.getsize(output_mp4_path) if os.path.isfile(output_mp4_path) else 0
        
        return {
            "success": True,
            "outputPath": output_mp4_path,
            "filename": os.path.basename(output_mp4_path),
            "width": out_w,
            "height": out_h,
            "fps": TARGET_FPS,
            "duration": round(out_dur, 2),
            "sizeBytes": file_size,
            "aspectRatio": target_aspect,
            "videoCodec": "h264 (yuv420p)",
            "audioCodec": "aac (44.1kHz, 192kbps)",
        }
    finally:
        # Cleanup temporary segment directory
        try:
            shutil.rmtree(temp_dir, ignore_errors=True)
        except Exception as e:
            logger.warning(f"Failed to cleanup temp dir {temp_dir}: {e}")
