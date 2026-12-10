/**
 * LongFormAI Render Framing & Geometry Synchronization
 *
 * Implements the single source of truth for converting TimelineItem transforms
 * into exact FFmpeg scale and crop coordinates for 1920x1080 16:9 output rendering.
 *
 * Invariant: What is framed inside PreviewCanvas's fixed 16:9 output frame is
 * identical in aspect ratio, scale, and placement to the rendered 1920x1080 video.
 */

export const TARGET_WIDTH = 1920;
export const TARGET_HEIGHT = 1080;
export const TARGET_ASPECT_RATIO = 16 / 9; // ~1.777777778
export const TARGET_FPS = 30;

export interface RenderClipGeometry {
  scaledWidth: number;
  scaledHeight: number;
  posX: number;
  posY: number;
  cropX: number;
  cropY: number;
  baseScale: number;
  totalScale: number;
  outputWidth: number;
  outputHeight: number;
  sourceAspectRatio: number;
  scaledAspectRatio: number;
}

/**
 * Calculates exact scaled dimensions and crop coordinates for the target canvas resolution.
 * Defaults to 1920x1080 (16:9) when targetWidth/targetHeight are omitted.
 *
 * Preserves source aspect ratio strictly (uniform scaling factor applied to both width and height).
 * Matches PreviewCanvas.tsx direct canvas framing.
 */
export function calculateRenderClipGeometry(
  sourceWidth: number,
  sourceHeight: number,
  scale: number = 1.0,
  panX: number = 0.0,
  panY: number = 0.0,
  targetWidth: number = TARGET_WIDTH,
  targetHeight: number = TARGET_HEIGHT
): RenderClipGeometry {
  const outW = targetWidth > 0 ? targetWidth : TARGET_WIDTH;
  const outH = targetHeight > 0 ? targetHeight : TARGET_HEIGHT;
  const srcW = sourceWidth > 0 ? sourceWidth : outW;
  const srcH = sourceHeight > 0 ? sourceHeight : outH;
  const sourceAspectRatio = srcW / srcH;

  // 1. Uniform base scale factor ensuring full target frame coverage with zero black bars
  const baseScale = Math.max(outW / srcW, outH / srcH);

  // 2. Uniform total scale factor including user zoom
  const userScale = Math.max(1.0, scale || 1.0);
  const totalScale = baseScale * userScale;

  // 3. Scaled dimensions (even integers for H.264 video codec compliance)
  const scaledWidth = Math.max(2, Math.round((srcW * totalScale) / 2) * 2);
  const scaledHeight = Math.max(2, Math.round((srcH * totalScale) / 2) * 2);

  // 4. Canvas top-left placement coordinates on target frame
  const deltaX = outW * ((panX || 0.0) / 100.0);
  const deltaY = outH * ((panY || 0.0) / 100.0);

  const posX = Math.round((outW - scaledWidth) / 2 + deltaX);
  const posY = Math.round((outH - scaledHeight) / 2 + deltaY);

  // 5. Crop offsets inside scaled footage for target window
  const rawCropX = Math.round((scaledWidth - outW) / 2 - deltaX);
  const rawCropY = Math.round((scaledHeight - outH) / 2 - deltaY);

  const maxCropX = Math.max(0, scaledWidth - outW);
  const maxCropY = Math.max(0, scaledHeight - outH);

  const cropX = Math.max(0, Math.min(maxCropX, rawCropX));
  const cropY = Math.max(0, Math.min(maxCropY, rawCropY));

  return {
    scaledWidth,
    scaledHeight,
    posX,
    posY,
    cropX,
    cropY,
    baseScale,
    totalScale,
    outputWidth: outW,
    outputHeight: outH,
    sourceAspectRatio,
    scaledAspectRatio: scaledWidth / scaledHeight,
  };
}

/**
 * Generates the optimal FFmpeg video filter string for a clip.
 */
export function generateFFmpegVideoFilter(
  geom: RenderClipGeometry,
  fps: number = TARGET_FPS
): string {
  const outW = geom.outputWidth || TARGET_WIDTH;
  const outH = geom.outputHeight || TARGET_HEIGHT;
  if (geom.scaledWidth >= outW && geom.scaledHeight >= outH) {
    return `[0:v]scale=${geom.scaledWidth}:${geom.scaledHeight}:force_original_aspect_ratio=disable,crop=${outW}:${outH}:${geom.cropX}:${geom.cropY},setsar=1,fps=${fps},setpts=PTS-STARTPTS[outv]`;
  }
  return `[0:v]scale=${geom.scaledWidth}:${geom.scaledHeight}:force_original_aspect_ratio=disable,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${fps},setpts=PTS-STARTPTS[outv]`;
}

