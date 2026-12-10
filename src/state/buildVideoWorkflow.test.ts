import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  normalizeDraftTimelineForResolution,
  runBuildVideoWorkflow,
  BuildVideoWorkflowContext,
} from './useProjectStore';
import {
  createInitialProjectForMode,
  HORIZONTAL_RESOLUTION,
  VERTICAL_RESOLUTION,
} from '../engine/schema';
import { prepareProjectPipeline } from '../engine/preparation';
import * as transcriptionEngine from '../engine/transcription';
import * as visionEngine from '../engine/vision';
import * as mediaAnalysisEngine from '../engine/mediaAnalysis';
import * as matchingEngine from '../engine/matching';
import type { LongFormProject, MediaAsset, ProjectMode, TimelineItem, VoiceoverTrack } from '../types/project';

function createHarness(initialMode: ProjectMode = 'vertical', withTranscript = false) {
  let activeMode: ProjectMode = initialMode;
  let sessionToken = 1;
  let project: LongFormProject = createInitialProjectForMode(initialMode, `${initialMode} proj`);

  const mediaAsset: MediaAsset = {
    id: 'm1',
    name: 'clip.jpg',
    type: 'image',
    url: 'blob:http://localhost/m1',
    width: 3000,
    height: 4000, // 3:4 portrait photo
    duration: 5,
    aspectRatio: 0.75,
    aspectRatioLabel: '3:4',
    analysis: {
      analyzed: true,
      semantic: {
        analyzed: true,
        description: 'A laptop on a desk',
        tags: ['laptop', 'desk'],
      },
    },
    createdAt: 1000,
  };

  project.media = [mediaAsset];
  project.voiceover = {
    id: 'vo_1',
    name: 'voiceover.mp3',
    type: 'audio',
    url: 'blob:http://localhost/vo_1',
    nativePath: 'file:///data/user/0/com.longformai.app/files/vo_1.mp3',
    duration: 6,
    volume: 1,
    isMuted: false,
    segments: withTranscript
      ? [{ id: 'seg_existing', startTime: 0, endTime: 4, text: 'Existing transcript line.' }]
      : [],
    createdAt: 1000,
  };

  const state = {
    isBuildInFlight: false,
    isPreparing: false,
    preparationProgress: null as any,
    preparationError: null as string | null,
    isGeneratingDraft: false,
    draftError: null as string | null,
    draftStats: null as any,
    selectedItemId: null as string | null,
    isDirty: false,
    historyCount: 0,
  };

  const makeContext = (overrides: Partial<BuildVideoWorkflowContext> = {}): BuildVideoWorkflowContext => {
    const capturedSession = sessionToken;
    const capturedMode = activeMode;
    return {
      getProject: () => project,
      isActive: () => sessionToken === capturedSession && activeMode === capturedMode,
      isBuildInFlight: () => state.isBuildInFlight,
      setBuildInFlight: (v) => {
        if (sessionToken === capturedSession && activeMode === capturedMode) {
          state.isBuildInFlight = v;
        }
      },
      setIsPreparing: (v) => {
        state.isPreparing = v;
      },
      setPreparationProgress: (p) => {
        state.preparationProgress = p;
      },
      setPreparationError: (e) => {
        state.preparationError = e;
      },
      setIsGeneratingDraft: (v) => {
        state.isGeneratingDraft = v;
      },
      setDraftError: (e) => {
        state.draftError = e;
      },
      setDraftStats: (s) => {
        state.draftStats = s;
      },
      setSelectedItemId: (id) => {
        state.selectedItemId = id;
      },
      setIsDirty: (d) => {
        state.isDirty = d;
      },
      saveHistory: () => {
        state.historyCount += 1;
      },
      applyPreparedProject: (updatedVoiceover?: VoiceoverTrack, updatedMedia?: MediaAsset[]) => {
        project = {
          ...project,
          voiceover: updatedVoiceover || project.voiceover,
          media: updatedMedia || project.media,
        };
        return project;
      },
      applyGeneratedTimeline: (timeline: TimelineItem[]) => {
        project = {
          ...project,
          timeline: normalizeDraftTimelineForResolution(timeline, project.media, project.resolution),
        };
      },
      ...overrides,
    };
  };

  return {
    getProject: () => project,
    state,
    switchMode: (nextMode: ProjectMode) => {
      activeMode = nextMode;
      sessionToken += 1;
      state.isBuildInFlight = false;
      state.isPreparing = false;
      state.isGeneratingDraft = false;
      project = createInitialProjectForMode(nextMode, `${nextMode} clean`);
    },
    cancel: () => {
      sessionToken += 1;
      state.isBuildInFlight = false;
    },
    makeContext,
  };
}

describe('Phase 7: First-Tap Build Video Workflow', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('A. untranscribed voiceover -> single Build completes transcription then generates draft once using fresh transcript', async () => {
    const harness = createHarness('vertical', false);
    const callOrder: string[] = [];

    const runPreparation = vi.fn(async (proj: LongFormProject) => {
      callOrder.push('prepare');
      expect(proj.voiceover?.segments).toEqual([]);
      return {
        success: true,
        voiceoverReady: true,
        mediaAnalyzedCount: 1,
        segmentsMatchedCount: 1,
        errors: [],
        updatedVoiceover: {
          ...proj.voiceover!,
          segments: [
            { id: 'seg_fresh', startTime: 0, endTime: 4, text: 'Freshly transcribed laptop narration.' },
          ],
        },
        updatedMedia: proj.media,
      };
    });

    const runDraftGeneration = vi.fn(async (segments: any[]) => {
      callOrder.push('draft');
      expect(segments).toHaveLength(1);
      expect(segments[0].id).toBe('seg_fresh');
      return {
        timeline: [
          {
            id: 'clip_1',
            mediaId: 'm1',
            trackIndex: 0,
            startTime: 0,
            duration: 4,
            sourceStart: 0,
            sourceDuration: 4,
            transform: {
              x: 0,
              y: 0,
              scale: 1,
              fitMode: 'cover' as const,
              crop: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        ],
        warnings: [],
        stats: { totalSegments: 1, matchedSegments: 1 } as any,
      };
    });

    const ctx = harness.makeContext({ runPreparation: runPreparation as any, runDraftGeneration: runDraftGeneration as any });

    // Trigger build once and verify concurrent second call while in-flight is ignored
    const firstPromise = runBuildVideoWorkflow(ctx);
    const concurrentResult = await runBuildVideoWorkflow(ctx);
    expect(concurrentResult.started).toBe(false);

    const firstResult = await firstPromise;

    expect(firstResult).toEqual({
      started: true,
      success: true,
      cancelled: false,
      draftGenerated: true,
    });
    expect(runPreparation).toHaveBeenCalledTimes(1);
    expect(runDraftGeneration).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['prepare', 'draft']);
    expect(harness.getProject().voiceover?.segments?.[0].id).toBe('seg_fresh');
    expect(harness.getProject().timeline).toHaveLength(1);
    // Vertical resolution (9:16) crop applied cleanly to 3:4 asset (0.75 width)
    expect(harness.getProject().timeline[0].transform.crop).toEqual({
      x: 0.125,
      y: 0,
      width: 0.75,
      height: 1,
    });
    expect(harness.state.isPreparing).toBe(false);
    expect(harness.state.isGeneratingDraft).toBe(false);
    expect(harness.state.isBuildInFlight).toBe(false);
    expect(harness.state.historyCount).toBe(1);
  });

  it('B. already-transcribed voiceover generates draft cleanly without calling transcription', async () => {
    const harness = createHarness('vertical', true);

    const transcribeSpy = vi.spyOn(transcriptionEngine, 'transcribeAudioFile');
    vi.spyOn(transcriptionEngine, 'releaseTranscriptionModel').mockResolvedValue(undefined);
    vi.spyOn(visionEngine, 'releaseVisionModel').mockResolvedValue(undefined);
    vi.spyOn(mediaAnalysisEngine, 'analyzeMediaAsset').mockResolvedValue(harness.getProject().media[0].analysis!);
    vi.spyOn(matchingEngine, 'batchMatchMediaForSegments').mockResolvedValue(new Map());
    vi.spyOn(matchingEngine, 'matchMediaForSegment').mockResolvedValue({
      segmentId: 'seg_existing',
      segmentText: 'Existing transcript line.',
      status: 'success',
      candidates: [{ mediaId: 'm1', mediaName: 'clip.jpg', score: 0.9, explanation: 'Match' }],
      unavailableCount: 0,
      modelUsed: 'minilm',
      matchedAt: Date.now(),
    });
    vi.spyOn(matchingEngine, 'releaseMatchingModel').mockResolvedValue(undefined);

    const runDraftGeneration = vi.fn(async (segments: any[]) => ({
      timeline: [
        {
          id: 'clip_existing',
          mediaId: 'm1',
          trackIndex: 0,
          startTime: 0,
          duration: 4,
          sourceStart: 0,
          sourceDuration: 4,
          transform: { x: 0, y: 0, scale: 1, fitMode: 'cover' as const, crop: { x: 0, y: 0, width: 1, height: 1 } },
        },
      ],
      warnings: [],
      stats: { totalSegments: segments.length, matchedSegments: 1 } as any,
    }));

    const result = await runBuildVideoWorkflow(
      harness.makeContext({
        runPreparation: prepareProjectPipeline,
        runDraftGeneration: runDraftGeneration as any,
      })
    );

    expect(result.success).toBe(true);
    expect(result.draftGenerated).toBe(true);
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(runDraftGeneration).toHaveBeenCalledTimes(1);
    expect(harness.getProject().timeline).toHaveLength(1);
  });

  it('C. preparation failure stops cleanly without generating draft and surfaces error state', async () => {
    const harness = createHarness('vertical', false);

    const runPreparation = vi.fn(async () => ({
      success: false,
      voiceoverReady: false,
      mediaAnalyzedCount: 0,
      segmentsMatchedCount: 0,
      errors: ['Transcription failed: native whisper timeout'],
    }));
    const runDraftGeneration = vi.fn();

    const result = await runBuildVideoWorkflow(
      harness.makeContext({
        runPreparation: runPreparation as any,
        runDraftGeneration: runDraftGeneration as any,
      })
    );

    expect(result.success).toBe(false);
    expect(result.draftGenerated).toBe(false);
    expect(runDraftGeneration).not.toHaveBeenCalled();
    expect(harness.state.preparationError).toBe('Transcription failed: native whisper timeout');
    expect(harness.getProject().timeline).toEqual([]);
    expect(harness.state.isPreparing).toBe(false);
    expect(harness.state.isGeneratingDraft).toBe(false);
    expect(harness.state.isBuildInFlight).toBe(false);
  });

  it('D. cancellation during preparation skips draft generation and avoids state updates', async () => {
    const harness = createHarness('vertical', false);

    let resolvePrep!: (val: any) => void;
    const runPreparation = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePrep = resolve;
        })
    );
    const runDraftGeneration = vi.fn();

    const buildPromise = runBuildVideoWorkflow(
      harness.makeContext({
        runPreparation: runPreparation as any,
        runDraftGeneration: runDraftGeneration as any,
      })
    );

    // Cancel (e.g., user reset or closed editor) while preparation is still awaiting
    harness.cancel();

    resolvePrep({
      success: true,
      voiceoverReady: true,
      mediaAnalyzedCount: 1,
      segmentsMatchedCount: 1,
      errors: [],
      updatedVoiceover: {
        ...harness.getProject().voiceover!,
        segments: [{ id: 'seg_late', startTime: 0, endTime: 4, text: 'Late transcript.' }],
      },
    });

    const result = await buildPromise;
    expect(result.cancelled).toBe(true);
    expect(result.draftGenerated).toBe(false);
    expect(runDraftGeneration).not.toHaveBeenCalled();
    expect(harness.getProject().voiceover?.segments).toEqual([]);
    expect(harness.getProject().timeline).toEqual([]);
  });

  it('E. operation initiated in Vertical cannot update Horizontal after a mode switch', async () => {
    const harness = createHarness('vertical', false);

    let resolvePrep!: (val: any) => void;
    const runPreparation = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePrep = resolve;
        })
    );
    const runDraftGeneration = vi.fn();

    const verticalCtx = harness.makeContext({
      runPreparation: runPreparation as any,
      runDraftGeneration: runDraftGeneration as any,
    });

    const verticalBuildPromise = runBuildVideoWorkflow(verticalCtx);

    // User switches from Vertical -> Horizontal mid-preparation
    harness.switchMode('horizontal');
    expect(harness.getProject().resolution).toEqual(HORIZONTAL_RESOLUTION);
    expect(harness.state.isPreparing).toBe(false);

    // Old vertical preparation resolves late
    resolvePrep({
      success: true,
      voiceoverReady: true,
      mediaAnalyzedCount: 1,
      segmentsMatchedCount: 1,
      errors: [],
      updatedVoiceover: {
        id: 'vo_stale_v',
        name: 'v.mp3',
        type: 'audio',
        url: '',
        duration: 5,
        volume: 1,
        isMuted: false,
        segments: [{ id: 'seg_v', startTime: 0, endTime: 4, text: 'Vertical narration.' }],
        createdAt: 1,
      },
    });

    const result = await verticalBuildPromise;
    expect(result.cancelled).toBe(true);
    expect(result.draftGenerated).toBe(false);
    expect(runDraftGeneration).not.toHaveBeenCalled();
    // Horizontal remains completely isolated
    expect(harness.getProject().resolution).toEqual(HORIZONTAL_RESOLUTION);
    expect(harness.getProject().voiceover).toBeUndefined();
    expect(harness.getProject().timeline).toEqual([]);
    expect(harness.state.isPreparing).toBe(false);
    expect(harness.state.isGeneratingDraft).toBe(false);
    expect(VERTICAL_RESOLUTION.aspectRatio).toBe('9:16');
  });
});
