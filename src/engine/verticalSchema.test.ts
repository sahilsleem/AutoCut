import { describe, it, expect } from 'vitest';
import {
  TARGET_ASPECT_RATIO,
  VERTICAL_ASPECT_RATIO,
  HORIZONTAL_RESOLUTION,
  VERTICAL_RESOLUTION,
  getResolutionAspectRatio,
  validateSupportedResolution,
  calculateDefaultCrop,
  calculateDefault16x9Crop,
  calculatePanBounds,
  createDefaultTransform,
  createInitialProject,
  exportProjectToPortableJSON,
  validateAndParseProjectJSON,
} from './schema';
import { validateProjectForRender } from './validation';
import { LongFormProject } from '../types/project';

describe('Phase 1: Project Format, Schema & Framing Generalization (16:9 & 9:16)', () => {
  describe('Backward Compatibility (Default 16:9)', () => {
    it('creates a 1920x1080 (16:9) project by default when no resolution is provided', () => {
      const project = createInitialProject('Default Horizontal');
      expect(project.resolution).toEqual({ width: 1920, height: 1080, aspectRatio: '16:9' });
      expect(getResolutionAspectRatio(project.resolution)).toBeCloseTo(16 / 9, 6);
      expect(project.frame?.enabled).toBe(false);
    });

    it('preserves identical 16:9 default crop and pan bounds when targetAspectRatio is omitted', () => {
      // 1920x1080 landscape into 16:9
      expect(calculateDefault16x9Crop(1920, 1080)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
      expect(calculateDefaultCrop(1920, 1080)).toEqual(calculateDefault16x9Crop(1920, 1080));

      // 1080x1920 portrait into 16:9
      const portCrop = calculateDefaultCrop(1080, 1920);
      expect(portCrop).toEqual(calculateDefault16x9Crop(1080, 1920));
      expect(portCrop.x).toBe(0);
      expect(portCrop.width).toBe(1);
      expect(portCrop.height).toBeCloseTo((9 / 16) / (16 / 9), 5);
      expect(portCrop.y + portCrop.height / 2).toBeCloseTo(0.5, 5);

      // 1080x1080 square into 16:9
      const sqCrop = calculateDefaultCrop(1080, 1080);
      expect(sqCrop).toEqual(calculateDefault16x9Crop(1080, 1080));
      expect(sqCrop.x).toBe(0);
      expect(sqCrop.width).toBe(1);
      expect(sqCrop.height).toBeCloseTo(1 / (16 / 9), 5);

      // Default pan bounds & transform
      expect(calculatePanBounds(1920, 1080, 1.0, 'cover')).toEqual({ minX: 0, maxX: 0, minY: 0, maxY: 0 });
      const vertBounds = calculatePanBounds(1080, 1920, 1.0, 'cover');
      expect(vertBounds.minX).toBe(0);
      expect(vertBounds.maxX).toBe(0);
      expect(vertBounds.maxY).toBeCloseTo(108.02, 1);

      const tf = createDefaultTransform(1080, 1920);
      expect(tf.fitMode).toBe('cover');
      expect(tf.crop).toEqual(portCrop);
    });

    it('parses legacy project JSON missing resolution as 1920x1080 (16:9)', () => {
      const legacyJson = JSON.stringify({
        version: '1.0',
        id: 'legacy_no_res',
        name: 'Legacy Project',
        fps: 30,
        media: [],
        timeline: [],
      });

      const parsed = validateAndParseProjectJSON(legacyJson);
      expect(parsed.isValid).toBe(true);
      expect(parsed.project?.resolution).toEqual(HORIZONTAL_RESOLUTION);
    });

    it('passes render validation for valid 16:9 project', () => {
      const project = createInitialProject('Valid 16:9');
      project.voiceover = {
        id: 'vo_1',
        name: 'vo.mp3',
        type: 'audio',
        url: '',
        duration: 10,
        volume: 1,
        isMuted: false,
        createdAt: 1000,
      };
      const res = validateProjectForRender(project);
      expect(res.isValid).toBe(true);
      expect(res.errors).toEqual([]);
      expect(res.warnings.some((w) => w.includes('16:9'))).toBe(true);
    });
  });

  describe('Vertical Format (1080x1920, 9:16)', () => {
    it('creates a valid 1080x1920 (9:16) project with frame disabled and no 16:9 overlay src', () => {
      const project = createInitialProject('Semantic Vertical', VERTICAL_RESOLUTION);
      expect(project.resolution).toEqual({ width: 1080, height: 1920, aspectRatio: '9:16' });
      expect(getResolutionAspectRatio(project.resolution)).toBeCloseTo(VERTICAL_ASPECT_RATIO, 6);
      expect(project.frame?.enabled).toBe(false);
      expect(project.frame?.src).toBeUndefined();
    });

    it('computes accurate 9:16 default crop and transform for portrait, landscape, and square sources', () => {
      // 1. 1080x1920 portrait source -> exact full frame
      const portraitTf = createDefaultTransform(1080, 1920, VERTICAL_ASPECT_RATIO);
      expect(portraitTf.fitMode).toBe('cover');
      expect(portraitTf.scale).toBe(1.0);
      expect(portraitTf.crop).toEqual({ x: 0, y: 0, width: 1, height: 1 });

      // 2. 1920x1080 landscape source -> centered horizontal crop (81/256 ≈ 0.3164)
      const landscapeTf = createDefaultTransform(1920, 1080, VERTICAL_ASPECT_RATIO);
      expect(landscapeTf.crop.y).toBe(0);
      expect(landscapeTf.crop.height).toBe(1);
      expect(landscapeTf.crop.width).toBeCloseTo((9 / 16) / (16 / 9), 5);
      expect(landscapeTf.crop.x + landscapeTf.crop.width / 2).toBeCloseTo(0.5, 5);

      // 3. 1080x1080 square source -> centered horizontal crop (width = 9/16 = 0.5625)
      const squareTf = createDefaultTransform(1080, 1080, VERTICAL_ASPECT_RATIO);
      expect(squareTf.crop.y).toBe(0);
      expect(squareTf.crop.height).toBe(1);
      expect(squareTf.crop.width).toBeCloseTo(0.5625, 5);
      expect(squareTf.crop.x).toBeCloseTo((1 - 0.5625) / 2, 5);
    });

    it('computes accurate 9:16 pan bounds for portrait, landscape, square, and zoomed media', () => {
      // 1080x1920 native portrait at 1.0x: locked on both axes
      const nativeBounds = calculatePanBounds(1080, 1920, 1.0, 'cover', VERTICAL_ASPECT_RATIO);
      expect(nativeBounds).toEqual({ minX: 0, maxX: 0, minY: 0, maxY: 0 });

      // 1080x1920 portrait at 2.0x zoom: +/- 50% on both axes
      const zoomedBounds = calculatePanBounds(1080, 1920, 2.0, 'cover', VERTICAL_ASPECT_RATIO);
      expect(zoomedBounds.minX).toBeCloseTo(-50, 1);
      expect(zoomedBounds.maxX).toBeCloseTo(50, 1);
      expect(zoomedBounds.minY).toBeCloseTo(-50, 1);
      expect(zoomedBounds.maxY).toBeCloseTo(50, 1);

      // 1920x1080 landscape into 9:16 at 1.0x: vertical locked, horizontal +/- 108.02%
      const landBounds = calculatePanBounds(1920, 1080, 1.0, 'cover', VERTICAL_ASPECT_RATIO);
      expect(landBounds.minY).toBe(0);
      expect(landBounds.maxY).toBe(0);
      expect(landBounds.maxX).toBeCloseTo(108.02, 1);
      expect(landBounds.minX).toBeCloseTo(-108.02, 1);

      // 1080x1080 square into 9:16 at 1.0x: vertical locked, horizontal +/- 38.89%
      const sqBounds = calculatePanBounds(1080, 1080, 1.0, 'cover', VERTICAL_ASPECT_RATIO);
      expect(sqBounds.minY).toBe(0);
      expect(sqBounds.maxY).toBe(0);
      expect(sqBounds.maxX).toBeCloseTo(38.89, 1);
      expect(sqBounds.minX).toBeCloseTo(-38.89, 1);

      // Ultra-tall 900x2100 (aspect < 9/16) into 9:16 at 1.0x: horizontal locked, vertical > 0
      const tallBounds = calculatePanBounds(900, 2100, 1.0, 'cover', VERTICAL_ASPECT_RATIO);
      expect(tallBounds.minX).toBe(0);
      expect(tallBounds.maxX).toBe(0);
      expect(tallBounds.maxY).toBeGreaterThan(15);
      expect(tallBounds.minY).toBeLessThan(-15);
    });

    it('serializes and parses a 9:16 project without converting it to 16:9 or enabling 16:9 overlay', () => {
      const project = createInitialProject('Vertical Export', VERTICAL_RESOLUTION);
      project.media.push({
        id: 'm_land',
        name: 'landscape.mp4',
        type: 'video',
        url: '',
        width: 1920,
        height: 1080,
        duration: 8,
        aspectRatio: TARGET_ASPECT_RATIO,
        aspectRatioLabel: '16:9 Native',
        createdAt: 1000,
      });
      project.timeline.push({
        id: 'clip_1',
        mediaId: 'm_land',
        trackIndex: 0,
        startTime: 0,
        duration: 5,
        sourceStart: 0,
        sourceDuration: 8,
        transform: createDefaultTransform(1920, 1080, VERTICAL_ASPECT_RATIO),
      });

      const exported = exportProjectToPortableJSON(project);
      const parsed = validateAndParseProjectJSON(exported);

      expect(parsed.isValid).toBe(true);
      expect(parsed.project?.resolution).toEqual({ width: 1080, height: 1920, aspectRatio: '9:16' });
      expect(parsed.project?.frame?.enabled).toBe(false);
      expect(parsed.project?.frame?.src).toBeUndefined();
      expect(parsed.project?.timeline[0].transform.crop.width).toBeCloseTo((9 / 16) / (16 / 9), 5);
    });

    it('defaults missing frame to disabled for 9:16 JSON imports', () => {
      const verticalNoFrameJson = JSON.stringify({
        version: '1.0',
        id: 'vert_no_frame',
        name: 'Vertical No Frame',
        resolution: { width: 1080, height: 1920, aspectRatio: '9:16' },
        fps: 30,
        media: [],
        timeline: [],
      });

      const parsed = validateAndParseProjectJSON(verticalNoFrameJson);
      expect(parsed.isValid).toBe(true);
      expect(parsed.project?.resolution).toEqual(VERTICAL_RESOLUTION);
      expect(parsed.project?.frame?.enabled).toBe(false);
    });

    it('passes render validation for valid 1080x1920 (9:16) project', () => {
      const project = createInitialProject('Vertical Render Valid', VERTICAL_RESOLUTION);
      project.media.push({
        id: 'm_1',
        name: 'clip.mp4',
        type: 'video',
        url: '',
        width: 1080,
        height: 1920,
        duration: 6,
        aspectRatio: VERTICAL_ASPECT_RATIO,
        aspectRatioLabel: '9:16 Vertical',
        createdAt: 1000,
      });
      project.timeline.push({
        id: 't_1',
        mediaId: 'm_1',
        trackIndex: 0,
        startTime: 0,
        duration: 5,
        sourceStart: 0,
        sourceDuration: 6,
        transform: createDefaultTransform(1080, 1920, VERTICAL_ASPECT_RATIO),
      });
      project.voiceover = {
        id: 'vo_1',
        name: 'voice.mp3',
        type: 'audio',
        url: '',
        duration: 5,
        volume: 1,
        isMuted: false,
        createdAt: 1000,
      };

      const validation = validateProjectForRender(project);
      expect(validation.isValid).toBe(true);
      expect(validation.errors).toEqual([]);
    });

    it('reports 9:16 in empty-timeline render warning for vertical projects', () => {
      const project = createInitialProject('Vertical Empty Timeline', VERTICAL_RESOLUTION);
      project.voiceover = {
        id: 'vo_1',
        name: 'voice.mp3',
        type: 'audio',
        url: '',
        duration: 5,
        volume: 1,
        isMuted: false,
        createdAt: 1000,
      };

      const validation = validateProjectForRender(project);
      expect(validation.isValid).toBe(true);
      expect(validation.warnings.some((w) => w.includes('9:16'))).toBe(true);
    });
  });

  describe('Invalid & Unsupported Formats', () => {
    it('rejects unsupported width/height combinations in validateSupportedResolution, JSON parser, and render validation', () => {
      const unsupportedCases = [
        { width: 1280, height: 720, aspectRatio: '16:9' },
        { width: 720, height: 1280, aspectRatio: '9:16' },
        { width: 1080, height: 1080, aspectRatio: '1:1' },
        { width: 0, height: 0, aspectRatio: '16:9' },
      ];

      for (const badRes of unsupportedCases) {
        const resCheck = validateSupportedResolution(badRes);
        expect(resCheck.resolution).toBeNull();
        expect(resCheck.error).toBeTruthy();

        const json = JSON.stringify({
          version: '1.0',
          id: 'bad_res',
          name: 'Bad Res',
          resolution: badRes,
          fps: 30,
          media: [],
          timeline: [],
        });
        const parsed = validateAndParseProjectJSON(json);
        expect(parsed.isValid).toBe(false);
        expect(parsed.errors.some((e) => e.toLowerCase().includes('resolution'))).toBe(true);

        const badProject = createInitialProject('Bad Render');
        (badProject as unknown as { resolution: unknown }).resolution = badRes;
        const renderCheck = validateProjectForRender(badProject as LongFormProject);
        expect(renderCheck.isValid).toBe(false);
        expect(renderCheck.errors.some((e) => e.toLowerCase().includes('resolution'))).toBe(true);
      }
    });

    it('rejects mismatched aspectRatio metadata for 1920x1080 and 1080x1920', () => {
      const mismatchedCases = [
        { width: 1920, height: 1080, aspectRatio: '9:16' },
        { width: 1080, height: 1920, aspectRatio: '16:9' },
        { width: 1080, height: 1920, aspectRatio: '1:1' },
      ];

      for (const badRes of mismatchedCases) {
        const resCheck = validateSupportedResolution(badRes);
        expect(resCheck.resolution).toBeNull();
        expect(resCheck.error).toContain('Invalid aspect ratio');

        const parsed = validateAndParseProjectJSON(
          JSON.stringify({
            version: '1.0',
            id: 'mismatch_res',
            name: 'Mismatch',
            resolution: badRes,
            fps: 30,
            media: [],
            timeline: [],
          })
        );
        expect(parsed.isValid).toBe(false);
        expect(parsed.errors.some((e) => e.includes('Invalid aspect ratio'))).toBe(true);

        const badProject = createInitialProject('Mismatch Render');
        (badProject as unknown as { resolution: unknown }).resolution = badRes;
        const renderCheck = validateProjectForRender(badProject as LongFormProject);
        expect(renderCheck.isValid).toBe(false);
        expect(renderCheck.errors.some((e) => e.includes('Invalid aspect ratio'))).toBe(true);
      }
    });
  });
});
