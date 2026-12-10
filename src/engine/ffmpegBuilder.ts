import { TimelineItem, ProjectFrameConfig } from '../types/project';
import {
  TARGET_WIDTH,
  TARGET_HEIGHT,
  TARGET_FPS,
  calculateRenderClipGeometry,
  generateFFmpegVideoFilter,
} from './renderFraming';

export interface RenderSegmentPlan {
  timelineItem?: TimelineItem;
  mediaPath?: string;
  isImage?: boolean;
  duration: number;
  outPath: string;
  width?: number;
  height?: number;
  targetWidth?: number;
  targetHeight?: number;
}

export interface RenderConcatPlan {
  concatListPath: string;
  voiceoverPath?: string;
  totalDuration: number;
  outPath: string;
  frameConfig?: ProjectFrameConfig;
  overlayAssetPath?: string;
  targetWidth?: number;
  targetHeight?: number;
}

/**
 * Builds the FFmpeg command array for rendering a single segment (or gap).
 * Does not execute anything. Produces string[] equivalent to Python render_engine.py.
 */
export function buildSegmentCommand(plan: RenderSegmentPlan): string[] {
  const targetW = plan.targetWidth && plan.targetWidth > 0 ? plan.targetWidth : TARGET_WIDTH;
  const targetH = plan.targetHeight && plan.targetHeight > 0 ? plan.targetHeight : TARGET_HEIGHT;

  // If no media is provided, generate a black gap
  if (!plan.timelineItem || !plan.mediaPath) {
    return [
      "ffmpeg", "-y", "-f", "lavfi",
      "-i", `color=c=black:s=${targetW}x${targetH}:r=${TARGET_FPS}:d=${plan.duration}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", `${TARGET_FPS}`,
      "-avoid_negative_ts", "make_zero", "-movflags", "+faststart",
      plan.outPath
    ];
  }

  const item = plan.timelineItem;
  const dur = plan.duration;
  const transform = item.transform || {};
  const scale = transform.scale !== undefined ? transform.scale : 1.0;
  const pan_x = transform.x !== undefined ? transform.x : 0.0;
  const pan_y = transform.y !== undefined ? transform.y : 0.0;
  const source_start = item.sourceStart ? Math.max(0.0, item.sourceStart) : 0.0;

  const src_w = plan.width || targetW;
  const src_h = plan.height || targetH;

  const geom = calculateRenderClipGeometry(src_w, src_h, scale, pan_x, pan_y, targetW, targetH);
  const filter_str = generateFFmpegVideoFilter(geom, TARGET_FPS);

  const cmd: string[] = ["ffmpeg", "-y"];
  if (plan.isImage) {
    cmd.push("-loop", "1", "-t", `${dur}`, "-i", plan.mediaPath);
  } else {
    if (source_start > 0.0) {
      cmd.push("-ss", `${source_start}`);
    }
    cmd.push("-i", plan.mediaPath);
  }

  cmd.push(
    "-filter_complex", filter_str,
    "-map", "[outv]",
    "-an",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-pix_fmt", "yuv420p",
    "-r", `${TARGET_FPS}`,
    "-t", `${dur}`,
    "-avoid_negative_ts", "make_zero",
    "-movflags", "+faststart",
    plan.outPath
  );
  
  return cmd;
}

/**
 * Builds the final FFmpeg command array that concatenates all segments and merges audio.
 */
export function buildConcatCommand(plan: RenderConcatPlan): string[] {
  const targetW = plan.targetWidth && plan.targetWidth > 0 ? plan.targetWidth : TARGET_WIDTH;
  const targetH = plan.targetHeight && plan.targetHeight > 0 ? plan.targetHeight : TARGET_HEIGHT;

  const final_cmd: string[] = [
    "ffmpeg",
    "-y",
    "-fflags", "+genpts",
    "-f", "concat",
    "-safe", "0",
    "-i", plan.concatListPath,
  ];

  if (plan.voiceoverPath) {
    final_cmd.push("-i", plan.voiceoverPath);
  } else {
    final_cmd.push("-f", "lavfi", "-i", `anullsrc=r=44100:cl=stereo:d=${plan.totalDuration}`);
  }

  const frameEnabled = plan.frameConfig?.enabled ?? true;
  const applyOverlay = frameEnabled && !!plan.overlayAssetPath;

  if (applyOverlay) {
    final_cmd.push(
      "-loop", "1",
        "-i", plan.overlayAssetPath!,
      "-filter_complex", `[2:v]scale=${targetW}:${targetH}:flags=lanczos[frame_overlay];[0:v][frame_overlay]overlay=0:0:shortest=1[outv]`,
      "-map", "[outv]",
      "-map", "1:a:0"
    );
  } else {
    final_cmd.push(
      "-map", "0:v:0",
      "-map", "1:a:0"
    );
  }

  final_cmd.push(
    "-c:v", "libx264",
    "-preset", "medium",
    "-crf", "22",
    "-pix_fmt", "yuv420p",
    "-r", `${TARGET_FPS}`,
    "-c:a", "aac",
    "-b:a", "192k",
    "-ar", "44100",
    "-ac", "2",
    "-t", `${plan.totalDuration}`,
    "-movflags", "+faststart",
    plan.outPath
  );

  return final_cmd;
}
