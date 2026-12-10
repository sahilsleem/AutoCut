import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, beforeEach } from 'vitest';
import App, { APP_MODE_OPTIONS } from '../App';
import LongFormEditor from '../LongFormEditor';
import ShortsEditor from '../ShortsEditor';
import { PreviewCanvas, computePreviewGeometry } from '../components/PreviewCanvas';
import { Header, getHeaderFormatBadge } from '../components/Header';
import { RenderModal, getRenderModalMetadata } from '../components/RenderModal';
import { RelinkModal } from '../components/RelinkModal';
import {
  clearLocalProject,
  loadProjectLocal,
  saveProjectLocal,
} from './persistence';
import {
  calculatePanBounds,
  createDefaultTransform,
  createInitialProjectForMode,
  getResolutionAspectRatio,
  HORIZONTAL_RESOLUTION,
  TARGET_ASPECT_RATIO,
  VERTICAL_ASPECT_RATIO,
  VERTICAL_RESOLUTION,
} from './schema';
import {
  loadHydratedProjectForMode,
  normalizeDraftTimelineForResolution,
  normalizeImportedProjectForMode,
  persistProjectForMode,
  resetPersistedProjectForMode,
} from '../state/useProjectStore';
import type { MediaAsset, TimelineItem } from '../types/project';

function makeAsset(id: string, width: number, height: number, name = 'clip.mp4'): MediaAsset {
  return {
    id,
    name,
    type: 'video',
    url: `blob:http://localhost/${id}`,
    width,
    height,
    duration: 10,
    aspectRatio: width / height,
    aspectRatioLabel: width < height ? '9:16 Vertical' : '16:9 Native',
    createdAt: 1000,
  };
}

function makeClip(id: string, mediaId: string, resolution = HORIZONTAL_RESOLUTION, assetW = 1920, assetH = 1080): TimelineItem {
  return {
    id,
    mediaId,
    trackIndex: 0,
    startTime: 0,
    duration: 5,
    sourceStart: 0,
    sourceDuration: 5,
    transform: createDefaultTransform(assetW, assetH, getResolutionAspectRatio(resolution)),
  };
}

describe('Phase 4: Semantic Vertical UI & Store Integration', () => {
  beforeEach(async () => {
    await clearLocalProject();
  });

  it('1. App home mode selector exposes Long-Form, Semantic Vertical, and Shorts clearly', () => {
    expect(APP_MODE_OPTIONS.map((o) => o.id)).toEqual(['longform', 'semantic_vertical', 'shorts']);
    expect(APP_MODE_OPTIONS[0].projectMode).toBe('horizontal');
    expect(APP_MODE_OPTIONS[1].projectMode).toBe('vertical');
    expect(APP_MODE_OPTIONS[2].projectMode).toBeUndefined();

    const html = renderToStaticMarkup(React.createElement(App));
    expect(html).toContain('data-mode="longform"');
    expect(html).toContain('Long-form Video');
    expect(html).toContain('16:9 Horizontal');

    expect(html).toContain('data-mode="semantic_vertical"');
    expect(html).toContain('Semantic Vertical');
    expect(html).toContain('9:16 Portrait • AI Semantic Editing');

    expect(html).toContain('data-mode="shorts"');
    expect(html).toContain('Shorts');
    expect(html).toContain('9:16 Portrait • Manual Quick Edit');
  });

  it('2-3. horizontal mode uses 1920x1080 and vertical mode uses 1080x1920 project data', async () => {
    const hProj = createInitialProjectForMode('horizontal', 'Horizontal Edit');
    const vProj = createInitialProjectForMode('vertical', 'Vertical Edit');

    await persistProjectForMode(hProj, 'horizontal');
    await persistProjectForMode(vProj, 'vertical');

    const loadedH = await loadHydratedProjectForMode('horizontal');
    const loadedV = await loadHydratedProjectForMode('vertical');

    expect(loadedH.project?.resolution).toEqual(HORIZONTAL_RESOLUTION);
    expect(loadedV.project?.resolution).toEqual(VERTICAL_RESOLUTION);
  });

  it('4-6. PreviewCanvas computes 9:16 vs 16:9 frames cleanly without stretching media', () => {
    // 9:16 preview inside constrained desktop/mobile editor stage (512x384)
    const verticalLandscapeClip = computePreviewGeometry({
      containerWidth: 512,
      containerHeight: 384,
      resolution: VERTICAL_RESOLUTION,
      sourceWidth: 1920,
      sourceHeight: 1080,
      scale: 1.0,
      fitMode: 'cover',
    });

    expect(verticalLandscapeClip.isVertical).toBe(true);
    expect(verticalLandscapeClip.targetAspectRatio).toBeCloseTo(VERTICAL_ASPECT_RATIO, 6);
    expect(verticalLandscapeClip.frameH).toBe(384);
    expect(verticalLandscapeClip.frameW).toBeCloseTo(384 * (9 / 16), 4);
    expect(verticalLandscapeClip.frameW / verticalLandscapeClip.frameH).toBeCloseTo(9 / 16, 6);
    // Landscape media fills 9:16 frame proportionally (no stretching)
    expect(verticalLandscapeClip.sourceDisplayW / verticalLandscapeClip.sourceDisplayH).toBeCloseTo(16 / 9, 5);
    expect(verticalLandscapeClip.bounds).toEqual(
      calculatePanBounds(1920, 1080, 1.0, 'cover', VERTICAL_ASPECT_RATIO)
    );

    // Square source inside 9:16 frame also preserves 1:1 ratio cleanly
    const verticalSquareClip = computePreviewGeometry({
      containerWidth: 360,
      containerHeight: 320,
      resolution: VERTICAL_RESOLUTION,
      sourceWidth: 1080,
      sourceHeight: 1080,
      scale: 1.5,
      fitMode: 'cover',
    });
    expect(verticalSquareClip.sourceDisplayW / verticalSquareClip.sourceDisplayH).toBeCloseTo(1.0, 5);
    expect(verticalSquareClip.bounds).toEqual(
      calculatePanBounds(1080, 1080, 1.5, 'cover', VERTICAL_ASPECT_RATIO)
    );

    // 16:9 preview preserves horizontal frame & portrait source ratio
    const horizontalPortraitClip = computePreviewGeometry({
      containerWidth: 512,
      containerHeight: 288,
      resolution: HORIZONTAL_RESOLUTION,
      sourceWidth: 1080,
      sourceHeight: 1920,
      scale: 1.0,
      fitMode: 'cover',
    });
    expect(horizontalPortraitClip.isVertical).toBe(false);
    expect(horizontalPortraitClip.targetAspectRatio).toBeCloseTo(TARGET_ASPECT_RATIO, 6);
    expect(horizontalPortraitClip.frameW).toBe(512);
    expect(horizontalPortraitClip.frameH).toBeCloseTo(288, 4);
    expect(horizontalPortraitClip.sourceDisplayW / horizontalPortraitClip.sourceDisplayH).toBeCloseTo(9 / 16, 5);
    expect(horizontalPortraitClip.bounds).toEqual(
      calculatePanBounds(1080, 1920, 1.0, 'cover', TARGET_ASPECT_RATIO)
    );
  });

  it('7. PreviewCanvas sets vertical 9:16 attributes and disables horizontal overlay by default', () => {
    const vProj = createInitialProjectForMode('vertical', 'Vertical Canvas Test');
    const vAsset = makeAsset('v_asset', 1080, 1920, 'portrait.mp4');
    const vClip = makeClip('v_clip', 'v_asset', VERTICAL_RESOLUTION, 1080, 1920);

    expect(vProj.frame).toEqual({ enabled: false });

    const verticalHtml = renderToStaticMarkup(
      React.createElement(PreviewCanvas, {
        activeItem: vClip,
        activeAsset: vAsset,
        resolution: vProj.resolution,
        frame: vProj.frame,
        currentTime: 0,
        isPlaying: false,
        onSeek: () => {},
        totalDuration: 10,
      })
    );
    expect(verticalHtml).toContain('data-aspect-ratio="9:16"');
    expect(verticalHtml).toContain('data-frame-overlay-enabled="false"');

    const hProj = createInitialProjectForMode('horizontal', 'Horizontal Canvas Test');
    hProj.frame = { enabled: true, id: 'bollywood_broadcast_frame', name: 'Bollywood', src: '/assets/frames/pip.png' };
    const hHtml = renderToStaticMarkup(
      React.createElement(PreviewCanvas, {
        activeItem: null,
        activeAsset: null,
        resolution: hProj.resolution,
        frame: hProj.frame,
        currentTime: 0,
        isPlaying: false,
        onSeek: () => {},
        totalDuration: 0,
      })
    );
    expect(hHtml).toContain('data-aspect-ratio="16:9"');
    expect(hHtml).toContain('data-frame-overlay-enabled="true"');
  });

  it('Header and RelinkModal display mode-appropriate format labels and resolution', () => {
    const hProj = createInitialProjectForMode('horizontal', 'H Header');
    const vProj = createInitialProjectForMode('vertical', 'V Header');
    vProj.media.push(makeAsset('missing_v', 1080, 1920, 'missing.mp4'));
    vProj.media[0].url = '';

    expect(getHeaderFormatBadge(hProj)).toEqual({
      modeLabel: 'Long-Form',
      resolutionText: '1920×1080',
      aspectRatio: '16:9',
    });
    expect(getHeaderFormatBadge(vProj)).toEqual({
      modeLabel: 'Semantic Vertical',
      resolutionText: '1080×1920',
      aspectRatio: '9:16',
    });

    const headerVHtml = renderToStaticMarkup(
      React.createElement(Header, {
        project: vProj,
        currentTime: 0,
        totalDuration: 0,
        onImportProject: () => {},
        onResetProject: () => {},
      })
    );
    expect(headerVHtml).toContain('Semantic Vertical · 1080×1920');
    expect(headerVHtml).not.toContain('1920×1080');

    const relinkVHtml = renderToStaticMarkup(
      React.createElement(RelinkModal, {
        isOpen: true,
        onClose: () => {},
        project: vProj,
        onRelinkFiles: () => {},
        onRelinkSingleAsset: () => {},
        onRelinkVoiceover: () => {},
      })
    );
    expect(relinkVHtml).toContain('9:16 framing transforms');
    expect(relinkVHtml).not.toContain('16:9 framing transforms');
  });

  it('8-11 & 15. mode switching, reset isolation, format validation, and rapid transitions keep states independent', async () => {
    const hProj = createInitialProjectForMode('horizontal', 'Feature Video');
    hProj.media.push(makeAsset('h_m1', 1920, 1080, 'wide.mp4'));
    hProj.timeline.push(makeClip('h_c1', 'h_m1', HORIZONTAL_RESOLUTION, 1920, 1080));

    const vProj = createInitialProjectForMode('vertical', 'Vertical Story');
    vProj.media.push(makeAsset('v_m1', 1080, 1920, 'tall.mp4'));
    vProj.timeline.push(makeClip('v_c1', 'v_m1', VERTICAL_RESOLUTION, 1080, 1920));

    await persistProjectForMode(hProj, 'horizontal');
    await persistProjectForMode(vProj, 'vertical');

    // Rapid alternating mode loads never mix or leak project IDs or timelines
    for (let i = 0; i < 5; i++) {
      const loadedV = await loadHydratedProjectForMode('vertical');
      const loadedH = await loadHydratedProjectForMode('horizontal');
      expect(loadedV.project?.id).toBe(vProj.id);
      expect(loadedV.project?.resolution).toEqual(VERTICAL_RESOLUTION);
      expect(loadedH.project?.id).toBe(hProj.id);
      expect(loadedH.project?.resolution).toEqual(HORIZONTAL_RESOLUTION);
    }

    // Resetting vertical leaves horizontal completely untouched
    const resetV = await resetPersistedProjectForMode('vertical', vProj);
    expect(resetV.id).not.toBe(vProj.id);
    expect(resetV.resolution).toEqual(VERTICAL_RESOLUTION);
    expect(resetV.timeline).toEqual([]);
    expect((await loadProjectLocal('vertical'))).toBeNull();
    expect((await loadProjectLocal('horizontal'))?.project.id).toBe(hProj.id);

    // Re-persist vertical, then resetting horizontal leaves vertical completely untouched
    await persistProjectForMode(vProj, 'vertical');
    const resetH = await resetPersistedProjectForMode('horizontal', hProj);
    expect(resetH.id).not.toBe(hProj.id);
    expect(resetH.resolution).toEqual(HORIZONTAL_RESOLUTION);
    expect((await loadProjectLocal('horizontal'))).toBeNull();
    expect((await loadProjectLocal('vertical'))?.project.id).toBe(vProj.id);

    // Cross-mode JSON import validation prevents silent conversion
    expect(normalizeImportedProjectForMode(hProj, 'vertical').ok).toBe(false);
    expect(normalizeImportedProjectForMode(vProj, 'horizontal').ok).toBe(false);
    expect(normalizeImportedProjectForMode(vProj, 'vertical').ok).toBe(true);
  });

  it('12. RenderModal displays exact resolution metadata for both vertical and horizontal projects', () => {
    const vProj = createInitialProjectForMode('vertical', 'Render V');
    vProj.timeline.push(makeClip('vc1', 'm1', VERTICAL_RESOLUTION));

    expect(getRenderModalMetadata(vProj)).toEqual({
      modeLabel: 'Semantic Vertical',
      width: 1080,
      height: 1920,
      aspectRatio: '9:16',
      resolutionLabel: '1080×1920 (9:16)',
    });

    const renderVHtml = renderToStaticMarkup(
      React.createElement(RenderModal, {
        isOpen: true,
        onClose: () => {},
        project: vProj,
        totalDuration: 15,
        onRelink: () => {},
      })
    );
    expect(renderVHtml).toContain('1080×1920 (9:16)');
    expect(renderVHtml).not.toContain('1920×1080');

    const hProj = createInitialProjectForMode('horizontal', 'Render H');
    hProj.timeline.push(makeClip('hc1', 'm1', HORIZONTAL_RESOLUTION));
    const renderHHtml = renderToStaticMarkup(
      React.createElement(RenderModal, {
        isOpen: true,
        onClose: () => {},
        project: hProj,
        totalDuration: 20,
        onRelink: () => {},
      })
    );
    expect(renderHHtml).toContain('1920×1080 (16:9)');
  });

  it('13. ShortsEditor still renders its original editor unchanged and LongFormEditor accepts both modes', () => {
    const shortsHtml = renderToStaticMarkup(
      React.createElement(ShortsEditor, { onBack: () => {} })
    );
    expect(shortsHtml).toContain('Timeline Trimmer');
    expect(shortsHtml).toContain('Main Caption');
    expect(shortsHtml).toContain('Curiosity');

    const longFormHtml = renderToStaticMarkup(
      React.createElement(LongFormEditor, { mode: 'horizontal', onBack: () => {} })
    );
    const verticalEditorHtml = renderToStaticMarkup(
      React.createElement(LongFormEditor, { mode: 'vertical', onBack: () => {} })
    );
    expect(longFormHtml.length).toBeGreaterThan(0);
    expect(verticalEditorHtml.length).toBeGreaterThan(0);
  });

  it('14. Legacy horizontal project without resolution loads into horizontal mode at 1920x1080', async () => {
    const legacy = {
      version: '1.0',
      id: 'legacy_proj_p4',
      name: 'Legacy Horizontal P4',
      fps: 30,
      timeline: [],
      media: [],
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z',
    };
    await saveProjectLocal(legacy as any);

    const loadedH = await loadHydratedProjectForMode('horizontal');
    expect(loadedH.project?.name).toBe('Legacy Horizontal P4');
    expect(loadedH.project?.resolution).toEqual(HORIZONTAL_RESOLUTION);
    expect(loadedH.project?.frame?.enabled).toBe(true);
    expect(await loadHydratedProjectForMode('vertical')).toEqual({ project: null, savedAt: null });
  });

  it('normalizes generated AI draft clip crop rectangles to project resolution (9:16 vs 16:9)', () => {
    const landscapeAsset = makeAsset('landscape_1', 1920, 1080, 'wide.mp4');
    const portraitAsset = makeAsset('portrait_1', 1080, 1920, 'tall.mp4');

    // Simulate draftTimeline output defaulting to 16:9 crop
    const rawDraft: TimelineItem[] = [
      makeClip('d1', 'landscape_1', HORIZONTAL_RESOLUTION, 1920, 1080),
      makeClip('d2', 'portrait_1', HORIZONTAL_RESOLUTION, 1080, 1920),
    ];

    const verticalNormalized = normalizeDraftTimelineForResolution(
      rawDraft,
      [landscapeAsset, portraitAsset],
      VERTICAL_RESOLUTION
    );
    // 16:9 clip inside 9:16 canvas gets centered narrow horizontal crop (~0.3164 width)
    expect(verticalNormalized[0].transform.crop.width).toBeCloseTo(9 / 16 / (16 / 9), 5);
    expect(verticalNormalized[0].transform.crop.height).toBe(1);
    // 9:16 portrait clip inside 9:16 canvas gets full frame crop (1x1)
    expect(verticalNormalized[1].transform.crop).toEqual({ x: 0, y: 0, width: 1, height: 1 });

    // Horizontal stays untouched
    const horizontalNormalized = normalizeDraftTimelineForResolution(
      rawDraft,
      [landscapeAsset, portraitAsset],
      HORIZONTAL_RESOLUTION
    );
    expect(horizontalNormalized[0].transform.crop).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(horizontalNormalized[1].transform.crop.height).toBeCloseTo((9 / 16) / (16 / 9), 5);
  });
});
