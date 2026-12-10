import React, { useRef, useEffect, useState, useCallback } from 'react';

import {
  TimelineItem,
  MediaAsset,
  TransformState,
  ProjectResolution,
  ProjectFrameConfig,
} from '../types/project';
import {
  calculatePanBounds,
  getProjectModeFromResolution,
  getResolutionAspectRatio,
  formatTimecode,
} from '../engine/schema';

// Transparent 1x1 pixel prevents Android System WebView from painting its default grey play-icon poster over unloaded <video> elements.
const TRANSPARENT_VIDEO_POSTER =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export interface PreviewGeometry {
  targetAspectRatio: number;
  isVertical: boolean;
  frameW: number;
  frameH: number;
  sourceWidth: number;
  sourceHeight: number;
  sourceDisplayW: number;
  sourceDisplayH: number;
  bounds: { minX: number; maxX: number; minY: number; maxY: number };
}

/**
 * Computes aspect-preserving canvas dimensions, proportional source media sizing (no stretching),
 * and pan boundaries derived dynamically from the project resolution.
 */
export function computePreviewGeometry(params: {
  containerWidth: number;
  containerHeight: number;
  resolution?: ProjectResolution;
  sourceWidth?: number;
  sourceHeight?: number;
  sourceAspectRatio?: number;
  scale?: number;
  fitMode?: TransformState['fitMode'];
}): PreviewGeometry {
  const targetAspectRatio = getResolutionAspectRatio(params.resolution);
  const isVertical = getProjectModeFromResolution(params.resolution) === 'vertical';

  const safeContainerW = params.containerWidth > 0 ? params.containerWidth : 800;
  const safeContainerH =
    params.containerHeight > 0 ? params.containerHeight : safeContainerW / targetAspectRatio;

  let frameW = safeContainerW;
  let frameH = frameW / targetAspectRatio;

  if (frameH > safeContainerH && safeContainerH > 0) {
    frameH = safeContainerH;
    frameW = frameH * targetAspectRatio;
  }

  const sourceWidth =
    params.sourceWidth || (params.sourceAspectRatio ? params.sourceAspectRatio * 1080 : 1920);
  const sourceHeight = params.sourceHeight || 1080;
  const sourceRatio =
    sourceWidth && sourceHeight > 0 ? sourceWidth / sourceHeight : targetAspectRatio;

  const fitMode = params.fitMode || 'cover';
  let sourceDisplayW: number;
  let sourceDisplayH: number;

  if (fitMode === 'contain') {
    if (sourceRatio > targetAspectRatio) {
      sourceDisplayW = frameW;
      sourceDisplayH = frameW / sourceRatio;
    } else {
      sourceDisplayH = frameH;
      sourceDisplayW = frameH * sourceRatio;
    }
  } else {
    if (sourceRatio < targetAspectRatio) {
      sourceDisplayW = frameW;
      sourceDisplayH = frameW / sourceRatio;
    } else {
      sourceDisplayH = frameH;
      sourceDisplayW = frameH * sourceRatio;
    }
  }

  const bounds = calculatePanBounds(
    sourceWidth,
    sourceHeight,
    params.scale || 1.0,
    fitMode,
    targetAspectRatio
  );

  return {
    targetAspectRatio,
    isVertical,
    frameW,
    frameH,
    sourceWidth,
    sourceHeight,
    sourceDisplayW,
    sourceDisplayH,
    bounds,
  };
}

interface PreviewCanvasProps {
  activeItem: TimelineItem | null;
  activeAsset: MediaAsset | null;
  resolution?: ProjectResolution;
  frame?: ProjectFrameConfig;
  currentTime: number;
  isPlaying: boolean;

  onSeek: (time: number) => void;
  totalDuration: number;
  onUpdateTransform?: (transformUpdates: Partial<TimelineItem['transform']>) => void;
}

export const PreviewCanvas: React.FC<PreviewCanvasProps> = React.memo(({
  activeItem,
  activeAsset,
  resolution,
  frame,
  currentTime,
  isPlaying,

  totalDuration,
  onUpdateTransform,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState({ width: 800, height: 450 });
  const [showOverlay, setShowOverlay] = useState(true);
  const [isInteractiveDragging, setIsInteractiveDragging] = useState(false);
  const dragStartPos = useRef({ mouseX: 0, mouseY: 0, initialX: 0, initialY: 0 });
  const touchPinchRef = useRef<{ initialDist: number; initialScale: number } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setContainerSize({ width: entry.contentRect.width, height: entry.contentRect.height });
        }
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const clipTime = activeItem
    ? Math.max(0, currentTime - activeItem.startTime + (activeItem.sourceStart || 0))
    : 0;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !activeAsset || activeAsset.type !== 'video') return;
    const drift = Math.abs(video.currentTime - clipTime);

    // Extreme smooth playback: DO NOT snap while playing unless it's way out of sync or just unpaused
    if (!isPlaying) {
      // Seeking slightly past 0 when needed ensures Android WebView paints the first decoded frame immediately instead of a blank frame
      const targetPausedTime = clipTime === 0 && video.readyState >= 1 ? 0.01 : clipTime;
      if (Math.abs(video.currentTime - targetPausedTime) > 0.05 || (clipTime === 0 && video.currentTime === 0)) {
        video.currentTime = targetPausedTime;
      }
      if (!video.paused) {
        video.pause();
      }
    } else {
      if (video.paused) {
        video.currentTime = clipTime;
        video.play().catch(() => {});
      } else if (drift > 1.5) {
        // Only force sync if drift is massive (e.g. clip changed or sought)
        video.currentTime = clipTime;
      }
    }
  }, [currentTime, isPlaying, clipTime, activeAsset]);

  const transform: TransformState = activeItem?.transform || {
    x: 0,
    y: 0,
    scale: 1.0,
    fitMode: 'cover',
    crop: { x: 0, y: 0, width: 1, height: 1 },
  };

  const {
    targetAspectRatio,
    isVertical,
    frameW,
    frameH,
    sourceWidth,
    sourceHeight,
    sourceDisplayW,
    sourceDisplayH,
    bounds,
  } = computePreviewGeometry({
    containerWidth: containerSize.width,
    containerHeight: containerSize.height,
    resolution,
    sourceWidth: activeAsset?.width,
    sourceHeight: activeAsset?.height,
    sourceAspectRatio: activeAsset?.aspectRatio,
    scale: transform.scale || 1.0,
    fitMode: transform.fitMode || 'cover',
  });

  const handlePointerDown = (e: React.PointerEvent) => {
    if (!activeItem || !onUpdateTransform) {
      if (e.target === containerRef.current || e.currentTarget === containerRef.current) {
        setShowOverlay(!showOverlay);
      }
      return;
    }
    setIsInteractiveDragging(true);
    dragStartPos.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      initialX: transform.x || 0,
      initialY: transform.y || 0,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!isInteractiveDragging || !activeItem || !onUpdateTransform) return;
    const deltaX = ((e.clientX - dragStartPos.current.mouseX) / Math.max(1, frameW)) * 100;
    const deltaY = ((e.clientY - dragStartPos.current.mouseY) / Math.max(1, frameH)) * 100;

    const targetX = dragStartPos.current.initialX + deltaX;
    const targetY = dragStartPos.current.initialY + deltaY;

    const clampedX = Math.max(bounds.minX, Math.min(bounds.maxX, targetX));
    const clampedY = Math.max(bounds.minY, Math.min(bounds.maxY, targetY));

    onUpdateTransform({
      x: Math.round(clampedX * 10) / 10,
      y: Math.round(clampedY * 10) / 10,
    });
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (!isInteractiveDragging) return;
    setIsInteractiveDragging(false);
    e.currentTarget.releasePointerCapture(e.pointerId);

    // Distinguish click from drag
    const moveDist = Math.hypot(
      e.clientX - dragStartPos.current.mouseX,
      e.clientY - dragStartPos.current.mouseY
    );
    if (moveDist < 5) {
      setShowOverlay(!showOverlay);
    }
  };

  const updateZoom = useCallback(
    (targetScale: number) => {
      if (!activeItem || !onUpdateTransform) return;
      const newScale = Math.min(4.0, Math.max(1.0, Math.round(targetScale * 100) / 100));
      const newBounds = calculatePanBounds(
        sourceWidth,
        sourceHeight,
        newScale,
        'cover',
        targetAspectRatio
      );
      const clampedX = Math.max(newBounds.minX, Math.min(newBounds.maxX, transform.x || 0));
      const clampedY = Math.max(newBounds.minY, Math.min(newBounds.maxY, transform.y || 0));
      onUpdateTransform({
        scale: newScale,
        x: Math.round(clampedX * 10) / 10,
        y: Math.round(clampedY * 10) / 10,
      });
    },
    [activeItem, onUpdateTransform, sourceWidth, sourceHeight, targetAspectRatio, transform]
  );

  const handleTouchStart = (e: React.TouchEvent) => {
    if (!activeItem || !onUpdateTransform) return;
    if (e.touches.length === 2) {
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      touchPinchRef.current = { initialDist: dist, initialScale: transform.scale || 1.0 };
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!touchPinchRef.current || !activeItem || !onUpdateTransform) return;
    if (e.touches.length === 2) {
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      const ratio = dist / Math.max(1, touchPinchRef.current.initialDist);
      updateZoom(touchPinchRef.current.initialScale * ratio);
    }
  };

  const panXPx = frameW * ((transform.x || 0) / 100);
  const panYPx = frameH * ((transform.y || 0) / 100);
  const isFrameOverlayActive = Boolean(!isVertical && frame?.enabled);

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      data-aspect-ratio={isVertical ? '9:16' : '16:9'}
      data-frame-overlay-enabled={isFrameOverlayActive ? 'true' : 'false'}
      className={`w-full h-full bg-black flex items-center justify-center relative overflow-hidden select-none ${onUpdateTransform ? 'cursor-grab active:cursor-grabbing' : ''}`}
      style={{ touchAction: 'none' }}
    >
      {activeAsset && activeItem ? (
        <div
          style={{ width: `${frameW}px`, height: `${frameH}px` }}
          className="relative flex items-center justify-center overflow-hidden bg-black shadow-inner"
        >
          <div
            className="absolute pointer-events-none"
            style={{
              width: `${sourceDisplayW}px`,
              height: `${sourceDisplayH}px`,
              transform: `translate(${panXPx}px, ${panYPx}px) scale(${transform.scale || 1.0})`,
              transformOrigin: 'center center',
            }}
          >
            {activeAsset.type === 'video' ? (
              <video
                ref={videoRef}
                src={activeAsset.url}
                poster={activeAsset.thumbnailUrl || TRANSPARENT_VIDEO_POSTER}
                preload="auto"
                onLoadedData={(e) => {
                  if (!isPlaying && e.currentTarget.currentTime === 0) {
                    e.currentTarget.currentTime = Math.max(0.01, clipTime);
                  }
                }}
                className="w-full h-full object-fill pointer-events-none"
                playsInline
                muted
              />
            ) : activeAsset.type === 'image' ? (
              <img
                src={activeAsset.url}
                className="w-full h-full object-fill pointer-events-none"
                draggable={false}
              />
            ) : null}
          </div>
        </div>
      ) : (
        <div
          style={isVertical ? { aspectRatio: '9 / 16' } : { aspectRatio: '16 / 9' }}
          className="h-full max-w-full flex items-center justify-center px-4 text-center border border-white/5 bg-slate-950/60"
        >
          <span className="text-slate-600 text-sm">Add your footage and voiceover below</span>
        </div>
      )}

      {/* Timecode Overlay */}
      {showOverlay && activeAsset && (
        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none z-10 transition-opacity duration-200">
          <div className="absolute bottom-3 left-3 text-white text-xs font-mono drop-shadow-md">
            {formatTimecode(currentTime)} / {formatTimecode(totalDuration)}
          </div>
        </div>
      )}
    </div>
  );
});
