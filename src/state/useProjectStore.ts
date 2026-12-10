import { useState, useEffect, useCallback, useRef } from 'react';
import {
  LongFormProject,
  MediaAsset,
  ProjectMode,
  ProjectResolution,
  TimelineItem,
  TransformState,
  VoiceoverTrack,
  ProjectFrameConfig,
} from '../types/project';
import {
  createDefaultTransform,
  createInitialProjectForMode,
  classifyAspectRatio,
  DEFAULT_BOLLYWOOD_FRAME,
  getProjectModeFromResolution,
  getResolutionAspectRatio,
  HORIZONTAL_RESOLUTION,
  normalizeFrameConfig,
  validateSupportedResolution,
} from '../engine/schema';
import { extractAudioWaveform } from '../engine/audio';
import { transcribeAudioFile } from '../engine/transcription';
import { analyzeMediaAsset } from '../engine/mediaAnalysis';
import { captureVideoThumbnail } from '../engine/mediaThumbnail';
import { releaseVisionModel } from '../engine/vision';
import { generateDraftTimeline, DraftOptions, DraftStats } from '../engine/draftTimeline';
import { prepareProjectPipeline, PreparationProgress, PreparationResult } from '../engine/preparation';
import {
  createMediaFolder,
  renameMediaFolder,
  deleteMediaFolder,
  cleanupDeletedFolderFromAssets,
  assignMediaToFolder as assignFolderHelper,
  removeMediaFromFolder as removeFolderHelper,
  setMediaFolders as setFoldersHelper,
} from '../engine/mediaFolders';
import {
  saveProjectLocal,
  loadProjectLocal,
  saveMediaBlob,
  deleteMediaBlob,
  clearProjectLocal,
  collectProjectAssetIds,
  collectProjectNativePaths,
  hydrateProjectWithBlobs,
  isNativePathReferencedByOtherMode,
} from '../engine/persistence';
import { removeNativeMedia, NativeVoiceoverAsset } from '../platform/androidMedia';

/**
 * Safely revokes a browser blob object URL if valid to prevent memory leaks
 */
function safeRevokeObjectURL(url?: string) {
  if (url && typeof url === 'string' && url.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
}

export function revokeProjectMediaUrls(
  project?: Pick<LongFormProject, 'media' | 'voiceover'> | null
): void {
  if (!project) return;
  if (project.voiceover?.url) {
    safeRevokeObjectURL(project.voiceover.url);
  }
  for (const m of project.media || []) {
    if (m.url) {
      safeRevokeObjectURL(m.url);
    }
  }
}

async function safeRemoveNativeMedia(nativePath: string | undefined, mode: ProjectMode): Promise<void> {
  if (!nativePath) return;
  try {
    const referencedElsewhere = await isNativePathReferencedByOtherMode(nativePath, mode);
    if (!referencedElsewhere) {
      await removeNativeMedia(nativePath);
    }
  } catch (e) {
    console.warn('Failed to safely remove native media:', e);
  }
}

export function normalizeImportedProjectForMode(
  imported: LongFormProject,
  mode: ProjectMode
): { ok: true; project: LongFormProject } | { ok: false; error: string } {
  let resolution: ProjectResolution = { ...HORIZONTAL_RESOLUTION };
  if (imported.resolution !== undefined && imported.resolution !== null) {
    const resCheck = validateSupportedResolution(imported.resolution);
    if (!resCheck.resolution) {
      return {
        ok: false,
        error: resCheck.error || 'Unsupported project resolution.',
      };
    }
    resolution = resCheck.resolution;
  }

  const importedMode = getProjectModeFromResolution(resolution);
  if (importedMode !== mode) {
    return {
      ok: false,
      error: `Cannot import ${importedMode} (${resolution.aspectRatio}) project into ${mode} mode without converting format.`,
    };
  }

  return {
    ok: true,
    project: {
      ...imported,
      resolution,
      frame: normalizeFrameConfig(imported.frame, resolution),
    },
  };
}

export async function loadHydratedProjectForMode(mode: ProjectMode): Promise<{
  project: LongFormProject | null;
  savedAt: number | null;
}> {
  const stored = await loadProjectLocal(mode);
  if (!stored || !stored.project) {
    return { project: null, savedAt: null };
  }
  const hydrated = await hydrateProjectWithBlobs(stored.project);
  return { project: hydrated, savedAt: stored.savedAt };
}

export async function persistProjectForMode(
  project: LongFormProject,
  mode: ProjectMode,
  revision: number = Date.now()
): Promise<void> {
  if (getProjectModeFromResolution(project.resolution) !== mode) {
    throw new Error(`Project resolution does not match ${mode} store mode.`);
  }
  await saveProjectLocal(project, revision, mode);
}

export function normalizeDraftTimelineForResolution(
  timeline: TimelineItem[],
  media: MediaAsset[],
  resolution?: ProjectResolution
): TimelineItem[] {
  const targetAspectRatio = getResolutionAspectRatio(resolution);
  const mediaById = new Map(media.map((m) => [m.id, m]));
  return timeline.map((item) => {
    const asset = mediaById.get(item.mediaId);
    if (!asset) return item;
    const defaultTransform = createDefaultTransform(asset.width, asset.height, targetAspectRatio);
    return {
      ...item,
      transform: {
        ...defaultTransform,
        ...item.transform,
        crop: defaultTransform.crop,
      },
    };
  });
}

export interface BuildVideoWorkflowContext {
  getProject: () => LongFormProject;
  isActive: () => boolean;
  isBuildInFlight: () => boolean;
  setBuildInFlight: (inFlight: boolean) => void;
  setIsPreparing: (preparing: boolean) => void;
  setPreparationProgress: (progress: PreparationProgress | null) => void;
  setPreparationError: (err: string | null) => void;
  setIsGeneratingDraft: (generating: boolean) => void;
  setDraftError: (err: string | null) => void;
  setDraftStats: (stats: DraftStats | null) => void;
  setSelectedItemId: (id: string | null) => void;
  setIsDirty: (dirty: boolean) => void;
  saveHistory: () => void;
  applyPreparedProject: (
    updatedVoiceover?: VoiceoverTrack,
    updatedMedia?: MediaAsset[]
  ) => LongFormProject;
  applyGeneratedTimeline: (timeline: TimelineItem[]) => void;
  runPreparation?: typeof prepareProjectPipeline;
  runDraftGeneration?: typeof generateDraftTimeline;
  draftOptions?: DraftOptions;
}

export interface BuildVideoWorkflowResult {
  started: boolean;
  success: boolean;
  cancelled: boolean;
  draftGenerated: boolean;
  error?: string;
}

/**
 * Coordinates one-click "Build my video" sequentially using live project state
 * instead of stale closures: runs preparation/transcription first, commits updated
 * voiceover/media synchronously, and generates the semantic draft exactly once.
 */
export async function runBuildVideoWorkflow(
  ctx: BuildVideoWorkflowContext
): Promise<BuildVideoWorkflowResult> {
  if (ctx.isBuildInFlight() || !ctx.isActive()) {
    return { started: false, success: false, cancelled: false, draftGenerated: false };
  }

  ctx.setBuildInFlight(true);
  const initialProject = ctx.getProject();
  const prepareFn = ctx.runPreparation ?? prepareProjectPipeline;
  const draftFn = ctx.runDraftGeneration ?? generateDraftTimeline;

  try {
    ctx.setIsPreparing(true);
    ctx.setPreparationError(null);
    ctx.setDraftError(null);

    const prepResult = await prepareFn(initialProject, (progress) => {
      if (ctx.isActive()) {
        ctx.setPreparationProgress(progress);
      }
    });

    if (!ctx.isActive()) {
      return { started: true, success: false, cancelled: true, draftGenerated: false };
    }

    let latestProject = ctx.getProject();
    if (prepResult.updatedVoiceover || prepResult.updatedMedia) {
      latestProject = ctx.applyPreparedProject(
        prepResult.updatedVoiceover,
        prepResult.updatedMedia
      );
      ctx.setIsDirty(true);
    }

    if (!prepResult.success) {
      const msg =
        prepResult.errors.length > 0
          ? prepResult.errors.join(' • ')
          : 'Preparation pipeline failed';
      ctx.setPreparationError(msg);
      return {
        started: true,
        success: false,
        cancelled: false,
        draftGenerated: false,
        error: msg,
      };
    }

    ctx.setIsPreparing(false);

    if (
      !latestProject.voiceover ||
      !latestProject.voiceover.segments ||
      latestProject.voiceover.segments.length === 0
    ) {
      const msg =
        'Transcript segments are required to generate an AI draft. Please transcribe your voiceover first.';
      ctx.setDraftError(msg);
      return {
        started: true,
        success: false,
        cancelled: false,
        draftGenerated: false,
        error: msg,
      };
    }

    if (latestProject.media.length === 0) {
      const msg =
        'Media assets are required to generate an AI draft. Please import and analyze media first.';
      ctx.setDraftError(msg);
      return {
        started: true,
        success: false,
        cancelled: false,
        draftGenerated: false,
        error: msg,
      };
    }

    ctx.saveHistory();
    ctx.setIsGeneratingDraft(true);

    const draftResult = await draftFn(
      latestProject.voiceover.segments,
      latestProject.media,
      {
        folders: latestProject.folders || [],
        ...(ctx.draftOptions || {}),
      }
    );

    if (!ctx.isActive()) {
      return { started: true, success: false, cancelled: true, draftGenerated: false };
    }

    ctx.applyGeneratedTimeline(draftResult.timeline);
    ctx.setDraftStats(draftResult.stats);
    if (draftResult.timeline.length > 0) {
      ctx.setSelectedItemId(draftResult.timeline[0].id);
    }
    ctx.setIsDirty(true);

    return {
      started: true,
      success: true,
      cancelled: false,
      draftGenerated: true,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Build video failed';
    if (ctx.isActive()) {
      ctx.setPreparationError(msg);
    }
    return {
      started: true,
      success: false,
      cancelled: !ctx.isActive(),
      draftGenerated: false,
      error: msg,
    };
  } finally {
    if (ctx.isActive()) {
      ctx.setIsPreparing(false);
      ctx.setIsGeneratingDraft(false);
    }
    ctx.setBuildInFlight(false);
  }
}

export async function resetPersistedProjectForMode(
  mode: ProjectMode,
  previousProject?: LongFormProject | null
): Promise<LongFormProject> {
  const extraAssetIds = Array.from(collectProjectAssetIds(previousProject));
  await clearProjectLocal(mode, extraAssetIds);

  if (previousProject) {
    const nativePaths = Array.from(collectProjectNativePaths(previousProject));
    await Promise.all(nativePaths.map((p) => safeRemoveNativeMedia(p, mode)));
    revokeProjectMediaUrls(previousProject);
  }

  return createInitialProjectForMode(mode);
}

export function useProject(mode: ProjectMode = 'horizontal') {
  const [project, setProject] = useState<LongFormProject>(() => {
    return createInitialProjectForMode(mode);
  });

  const [past, setPast] = useState<LongFormProject[]>([]);
  const [future, setFuture] = useState<LongFormProject[]>([]);
  const [isHydrating, setIsHydrating] = useState<boolean>(true);
  const [isSavingLocal, setIsSavingLocal] = useState<boolean>(false);
  const [lastSavedTime, setLastSavedTime] = useState<number | null>(null);

  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [timelineScale, setTimelineScale] = useState<number>(24); // pixels per second
  const [isTranscribing, setIsTranscribing] = useState<boolean>(false);
  const [transcriptionError, setTranscriptionError] = useState<string | null>(null);
  const [isGeneratingDraft, setIsGeneratingDraft] = useState<boolean>(false);
  const [draftStats, setDraftStats] = useState<DraftStats | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [isPreparing, setIsPreparing] = useState<boolean>(false);
  const [preparationProgress, setPreparationProgress] = useState<PreparationProgress | null>(null);
  const [preparationError, setPreparationError] = useState<string | null>(null);

  const playAnimationRef = useRef<number | null>(null);
  const lastTickTimeRef = useRef<number>(0);
  const currentTimeRef = useRef<number>(0);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);

  const projectRef = useRef<LongFormProject>(project);
  projectRef.current = project;
  const modeRef = useRef<ProjectMode>(mode);
  const previousModeRef = useRef<ProjectMode>(mode);
  const isHydratingRef = useRef<boolean>(isHydrating);
  isHydratingRef.current = isHydrating;
  const isDirtyRef = useRef<boolean>(isDirty);
  isDirtyRef.current = isDirty;
  const sessionTokenRef = useRef<number>(0);
  const isBuildInFlightRef = useRef<boolean>(false);
  const saveTimeoutRef = useRef<number | null>(null);

  // 1. Mode-aware Local State Hydration from IndexedDB on startup and mode switch
  useEffect(() => {
    let isMounted = true;
    const prevMode = previousModeRef.current;
    const isModeSwitch = prevMode !== mode;

    if (saveTimeoutRef.current) {
      window.clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    // Flush any unsaved dirty edits for the previous mode before resetting to the new mode
    if (isModeSwitch && !isHydratingRef.current && isDirtyRef.current) {
      const prevSnapshot = projectRef.current;
      if (getProjectModeFromResolution(prevSnapshot.resolution) === prevMode) {
        persistProjectForMode(prevSnapshot, prevMode).catch((err) =>
          console.warn('Flush save on mode switch error:', err)
        );
      }
    }

    previousModeRef.current = mode;
    modeRef.current = mode;
    isBuildInFlightRef.current = false;
    const activeSession = ++sessionTokenRef.current;

    if (isModeSwitch) {
      if (audioPlayerRef.current) {
        audioPlayerRef.current.pause();
        audioPlayerRef.current.src = '';
      }
      revokeProjectMediaUrls(projectRef.current);
      const fresh = createInitialProjectForMode(mode);
      projectRef.current = fresh;
      setProject(fresh);
      setPast([]);
      setFuture([]);
      setSelectedItemId(null);
      setSelectedMediaId(null);
      setActiveFolderId(null);
      currentTimeRef.current = 0;
      setCurrentTime(0);
      setIsPlaying(false);
      setIsDirty(false);
      setLastSavedTime(null);
      setDraftStats(null);
      setDraftError(null);
      setTranscriptionError(null);
      setPreparationProgress(null);
      setPreparationError(null);
    }

    isHydratingRef.current = true;
    setIsHydrating(true);

    (async () => {
      try {
        const { project: hydrated, savedAt } = await loadHydratedProjectForMode(mode);
        if (hydrated && isMounted && sessionTokenRef.current === activeSession && modeRef.current === mode) {
          setProject(hydrated);
          setPast([]);
          setFuture([]);
          setLastSavedTime(savedAt);
          setIsDirty(false);
        }
      } catch (err) {
        console.warn('Failed to load local project on startup:', err);
      } finally {
        if (isMounted && sessionTokenRef.current === activeSession) {
          isHydratingRef.current = false;
          setIsHydrating(false);
        }
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [mode]);

  // 2. Debounced Local Autosave on Project State Mutations
  useEffect(() => {
    if (isHydrating) return;

    if (saveTimeoutRef.current) {
      window.clearTimeout(saveTimeoutRef.current);
    }

    const targetMode = mode;
    const targetSession = sessionTokenRef.current;
    const snapshot = project;

    saveTimeoutRef.current = window.setTimeout(async () => {
      if (sessionTokenRef.current !== targetSession || modeRef.current !== targetMode) {
        return;
      }
      if (getProjectModeFromResolution(snapshot.resolution) !== targetMode) {
        return;
      }
      setIsSavingLocal(true);
      try {
        await persistProjectForMode(snapshot, targetMode);
        if (sessionTokenRef.current === targetSession) {
          setLastSavedTime(Date.now());
        }
      } catch (err) {
        console.warn('Autosave error:', err);
      } finally {
        if (sessionTokenRef.current === targetSession) {
          setIsSavingLocal(false);
        }
      }
    }, 400);

    return () => {
      if (saveTimeoutRef.current) {
        window.clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
    };
  }, [project, isHydrating, mode]);

  // 3. Page Lifecycle & Backgrounding Flush (visibilitychange, pagehide, beforeunload)
  useEffect(() => {
    const flushSave = async () => {
      const activeMode = modeRef.current;
      const activeSession = sessionTokenRef.current;
      const snapshot = projectRef.current;
      if (
        !isHydratingRef.current &&
        snapshot &&
        getProjectModeFromResolution(snapshot.resolution) === activeMode
      ) {
        try {
          await persistProjectForMode(snapshot, activeMode);
          if (sessionTokenRef.current === activeSession) {
            setLastSavedTime(Date.now());
          }
        } catch (e) {
          console.warn('Flush save error:', e);
        }
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushSave();
      }
    };

    const handlePageHide = () => {
      flushSave();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
    };
  }, [isHydrating, mode]);

  // Initialize hidden audio element for voiceover playback synchronization
  useEffect(() => {
    if (!audioPlayerRef.current) {
      const audio = new Audio();
      audio.preload = 'auto';
      audioPlayerRef.current = audio;
    }
    return () => {
      if (audioPlayerRef.current) {
        audioPlayerRef.current.pause();
        audioPlayerRef.current.src = '';
      }
    };
  }, []);

  // Update audio source when voiceover changes
  useEffect(() => {
    const audio = audioPlayerRef.current;
    if (!audio) return;

    if (project.voiceover?.url) {
      if (audio.src !== project.voiceover.url) {
        audio.src = project.voiceover.url;
      }
      audio.volume = project.voiceover.isMuted ? 0 : project.voiceover.volume;
    } else {
      audio.pause();
      audio.src = '';
    }
  }, [project.voiceover?.url, project.voiceover?.volume, project.voiceover?.isMuted]);

  // Visual duration from timeline clips
  const visualDuration = project.timeline.reduce((acc, item) => {
    const itemEnd = item.startTime + item.duration;
    return Math.max(acc, itemEnd);
  }, 0);

  // Total project duration: Audio duration becomes primary backbone when voiceover exists
  const totalDuration = project.voiceover
    ? Math.max(project.voiceover.duration, visualDuration)
    : visualDuration;

  // Synchronize audio playback & playhead animation loop
  useEffect(() => {
    const audio = audioPlayerRef.current;

    if (isPlaying) {
      lastTickTimeRef.current = performance.now();

      // Start audio playback once if voiceover exists and position is within range
      if (audio && project.voiceover && currentTimeRef.current < project.voiceover.duration) {
        if (Math.abs(audio.currentTime - currentTimeRef.current) > 0.05) {
          audio.currentTime = currentTimeRef.current;
        }
        audio.play().catch((err) => console.warn('Audio play warning:', err));
      }

      const tick = (now: number) => {
        // When voiceover audio is active and playing, use audio.currentTime as the master clock
        if (audio && project.voiceover && !audio.paused && !audio.ended) {
          const audioPos = audio.currentTime;
          currentTimeRef.current = audioPos;
          setCurrentTime(audioPos);

          if (totalDuration > 0 && audioPos >= totalDuration) {
            setIsPlaying(false);
            audio.pause();
            audio.currentTime = 0;
            currentTimeRef.current = 0;
            setCurrentTime(0);
            return;
          }
        } else {
          const delta = (now - lastTickTimeRef.current) / 1000;
          const next = currentTimeRef.current + delta;
          currentTimeRef.current = next;

          if (totalDuration > 0 && next >= totalDuration) {
            setIsPlaying(false);
            if (audio) {
              audio.pause();
              audio.currentTime = 0;
            }
            currentTimeRef.current = 0;
            setCurrentTime(0);
            return;
          }
          setCurrentTime(next);
        }

        lastTickTimeRef.current = now;
        playAnimationRef.current = requestAnimationFrame(tick);
      };

      playAnimationRef.current = requestAnimationFrame(tick);
    } else {
      if (playAnimationRef.current) {
        cancelAnimationFrame(playAnimationRef.current);
        playAnimationRef.current = null;
      }
      if (audio && !audio.paused) {
        audio.pause();
      }
    }

    return () => {
      if (playAnimationRef.current) {
        cancelAnimationFrame(playAnimationRef.current);
        playAnimationRef.current = null;
      }
    };
  }, [isPlaying, totalDuration, project.voiceover]);

  // Synchronize audio seek when user scrubs timeline
  const handleSeek = useCallback(
    (time: number) => {
      const clampedTime = Math.max(0, time);
      currentTimeRef.current = clampedTime;
      setCurrentTime(clampedTime);
      const audio = audioPlayerRef.current;
      if (audio && project.voiceover) {
        if (clampedTime <= project.voiceover.duration) {
          audio.currentTime = clampedTime;
        } else {
          audio.currentTime = project.voiceover.duration;
        }
      }
    },
    [project.voiceover]
  );

  // Set Voiceover Audio (Local Ingestion + Peak Waveform Extraction)
  const setVoiceoverAudio = useCallback(async (file: File) => {
    const activeMode = modeRef.current;
    const activeSession = sessionTokenRef.current;
    const ext = file.name.split('.').pop()?.toLowerCase() || 'audio';
    const url = URL.createObjectURL(file);
    const id = `voiceover_${Date.now()}`;

    // Persist audio blob to IndexedDB under current mode
    try {
      await saveMediaBlob(id, file, file.name, 'audio', activeMode);
    } catch (e) {
      console.warn('Failed to persist voiceover blob:', e);
    }

    // 1. Extract duration
    let duration = 0;
    try {
      const audioEl = document.createElement('audio');
      audioEl.preload = 'metadata';
      await new Promise<void>((resolve) => {
        audioEl.onloadedmetadata = () => {
          duration = audioEl.duration || 0;
          resolve();
        };
        audioEl.onerror = () => resolve();
        audioEl.src = url;
      });
    } catch (e) {
      console.warn('Audio metadata extraction error:', e);
    }

    // 2. Extract true Web Audio API waveform amplitudes
    let waveformData: number[] = [];
    try {
      waveformData = await extractAudioWaveform(file, 240);
    } catch (e) {
      console.warn('Waveform extraction fallback:', e);
      waveformData = Array(240).fill(0.3);
    }

    if (sessionTokenRef.current !== activeSession || modeRef.current !== activeMode) {
      safeRevokeObjectURL(url);
      deleteMediaBlob(id, activeMode).catch(() => {});
      return;
    }

    setProject((prev) => {
      // Clean up previous voiceover blob URL and storage safely
      if (prev.voiceover?.id && prev.voiceover.id !== id) {
        deleteMediaBlob(prev.voiceover.id, activeMode).catch(() => {});
      }
      if (prev.voiceover?.nativePath) {
        safeRemoveNativeMedia(prev.voiceover.nativePath, activeMode).catch(() => {});
      }
      if (prev.voiceover?.url && !prev.voiceover?.nativePath && prev.voiceover.url !== url) {
        safeRevokeObjectURL(prev.voiceover.url);
      }

      const voiceover: VoiceoverTrack = {
        id,
        name: file.name,
        type: 'audio',
        url,
        file,
        duration: Math.max(0.5, duration),
        size: file.size,
        format: ext,
        waveformData,
        volume: 1.0,
        isMuted: false,
        segments: [],
        createdAt: Date.now(),
      };

      return {
        ...prev,
        voiceover,
        updatedAt: new Date().toISOString(),
      };
    });
    setIsDirty(true);
    setTranscriptionError(null);
  }, []);

  // Set Native Voiceover Audio (Android native file picker)
  const addNativeVoiceover = useCallback(async (asset: NativeVoiceoverAsset) => {
    const activeMode = modeRef.current;
    const activeSession = sessionTokenRef.current;
    const ext = asset.name.split('.').pop()?.toLowerCase() || 'mp3';
    const id = `voiceover_${Date.now()}`;

    // 1. Extract duration if not already present
    let duration = asset.duration || 0;
    if (!duration) {
      try {
        const audioEl = document.createElement('audio');
        audioEl.preload = 'metadata';
        await new Promise<void>((resolve) => {
          audioEl.onloadedmetadata = () => {
            duration = audioEl.duration || 0;
            resolve();
          };
          audioEl.onerror = () => resolve();
          audioEl.src = asset.webPath;
        });
      } catch (e) {
        console.warn('Native audio metadata extraction error:', e);
      }
    }

    if (sessionTokenRef.current !== activeSession || modeRef.current !== activeMode) {
      return;
    }

    // 2. Waveform representation for timeline display (lightweight default)
    const waveformData = Array(240).fill(0.3);

    setProject((prev) => {
      // Clean up previous voiceover blob/file
      if (prev.voiceover?.id && prev.voiceover.id !== id) {
        deleteMediaBlob(prev.voiceover.id, activeMode).catch(() => {});
      }
      if (prev.voiceover?.nativePath && prev.voiceover.nativePath !== asset.nativePath) {
        safeRemoveNativeMedia(prev.voiceover.nativePath, activeMode).catch(() => {});
      }
      if (prev.voiceover?.url && !prev.voiceover?.nativePath && prev.voiceover.url !== asset.webPath) {
        safeRevokeObjectURL(prev.voiceover.url);
      }

      const voiceover: VoiceoverTrack = {
        id,
        name: asset.name,
        type: 'audio',
        url: asset.webPath,
        nativePath: asset.nativePath,
        duration: Math.max(0.5, duration),
        size: asset.size,
        format: ext,
        waveformData,
        volume: 1.0,
        isMuted: false,
        segments: [],
        createdAt: Date.now(),
      };

      return {
        ...prev,
        voiceover,
        updatedAt: new Date().toISOString(),
      };
    });
    setIsDirty(true);
    setTranscriptionError(null);
  }, []);

  // Remove Voiceover Audio
  const removeVoiceoverAudio = useCallback(() => {
    const activeMode = modeRef.current;
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current.src = '';
    }
    setProject((prev) => {
      if (prev.voiceover?.id) {
        deleteMediaBlob(prev.voiceover.id, activeMode).catch(() => {});
      }
      if (prev.voiceover?.nativePath) {
        safeRemoveNativeMedia(prev.voiceover.nativePath, activeMode).catch(() => {});
      }
      if (prev.voiceover?.url && !prev.voiceover?.nativePath) {
        safeRevokeObjectURL(prev.voiceover.url);
      }
      return {
        ...prev,
        voiceover: undefined,
        updatedAt: new Date().toISOString(),
      };
    });
    setIsDirty(true);
    setTranscriptionError(null);
  }, []);

  // Run Local Transcription
  const transcribeVoiceover = useCallback(
    async (options: { modelSize: 'tiny' | 'base' | 'small' } = { modelSize: 'base' }) => {
      if (!project.voiceover) {
        setTranscriptionError('Please import a voiceover audio file first.');
        return;
      }

      const activeSession = sessionTokenRef.current;
      const activeMode = modeRef.current;
      setIsTranscribing(true);
      setTranscriptionError(null);

      try {
        let audioSource: File | Blob | undefined;
        const nativePath = project.voiceover.nativePath;

        if (!nativePath) {
          if (project.voiceover.file) {
            audioSource = project.voiceover.file;
          } else if (project.voiceover.url) {
            const res = await fetch(project.voiceover.url);
            audioSource = await res.blob();
          } else {
            throw new Error('Audio file source not available in memory.');
          }
        }

        const result = await transcribeAudioFile(audioSource, project.voiceover.name, {
          modelSize: options.modelSize,
          nativePath,
        });

        if (sessionTokenRef.current !== activeSession || modeRef.current !== activeMode) {
          return;
        }

        setProject((prev) => {
          if (!prev.voiceover) return prev;
          return {
            ...prev,
            voiceover: {
              ...prev.voiceover,
              segments: result.segments,
            },
            updatedAt: new Date().toISOString(),
          };
        });
        setIsDirty(true);
      } catch (err: unknown) {
        if (sessionTokenRef.current === activeSession && modeRef.current === activeMode) {
          const msg = err instanceof Error ? err.message : 'Transcription failed.';
          setTranscriptionError(msg);
        }
      } finally {
        if (sessionTokenRef.current === activeSession && modeRef.current === activeMode) {
          setIsTranscribing(false);
        }
      }
    },
    [project.voiceover]
  );

  // Update transcript segment text
  const updateTranscriptSegmentText = useCallback((segmentId: string, newText: string) => {
    setProject((prev) => {
      if (!prev.voiceover || !prev.voiceover.segments) return prev;

      const updatedSegments = prev.voiceover.segments.map((seg) =>
        seg.id === segmentId ? { ...seg, text: newText } : seg
      );

      return {
        ...prev,
        voiceover: {
          ...prev.voiceover,
          segments: updatedSegments,
        },
        updatedAt: new Date().toISOString(),
      };
    });
    setIsDirty(true);
  }, []);

  // Analyze a specific Media Asset locally (Keyframes & Visual Stats)
  const analyzeMedia = useCallback(async (mediaId: string) => {
    const asset = project.media.find((m) => m.id === mediaId);
    if (!asset) return;

    // Set analyzing state
    setProject((prev) => ({
      ...prev,
      media: prev.media.map((m) =>
        m.id === mediaId ? { ...m, analysis: { analyzed: false, analyzing: true } } : m
      ),
    }));

    try {
      const analysisResult = await analyzeMediaAsset(asset);
      setProject((prev) => ({
        ...prev,
        media: prev.media.map((m) =>
          m.id === mediaId ? { ...m, analysis: analysisResult } : m
        ),
      }));
      setIsDirty(true);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : 'Analysis failed';
      setProject((prev) => ({
        ...prev,
        media: prev.media.map((m) =>
          m.id === mediaId
            ? { ...m, analysis: { analyzed: false, analyzing: false, error: errMsg } }
            : m
        ),
      }));
    } finally {
      await releaseVisionModel();
    }
  }, [project.media]);

  // Analyze All Media Assets sequentially and update progress
  const analyzeAllMedia = useCallback(async () => {
    const unanalyzed = project.media.filter((m) => !m.analysis?.analyzed);
    const targets = unanalyzed.length > 0 ? unanalyzed : project.media;
    if (targets.length === 0) return;

    setIsPreparing(true);
    setPreparationProgress({
      stage: 'analyzing_media',
      percent: 0,
      message: `Analyzing 0/${targets.length} media assets...`,
    });

    try {
      for (let i = 0; i < targets.length; i++) {
        const targetAsset = targets[i];
        setPreparationProgress({
          stage: 'analyzing_media',
          percent: Math.round(((i + 1) / targets.length) * 100),
          message: `Analyzing visual media (${i + 1}/${targets.length}): ${targetAsset.name}...`,
          currentItem: targetAsset.name,
        });

        // Mark this asset analyzing
        setProject((prev) => ({
          ...prev,
          media: prev.media.map((m) =>
            m.id === targetAsset.id ? { ...m, analysis: { analyzed: false, analyzing: true } } : m
          ),
        }));

        try {
          const analysisResult = await analyzeMediaAsset(targetAsset);
          setProject((prev) => ({
            ...prev,
            media: prev.media.map((m) =>
              m.id === targetAsset.id ? { ...m, analysis: analysisResult } : m
            ),
          }));
          setIsDirty(true);
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : 'Analysis failed';
          console.warn(`Analysis failed for ${targetAsset.name}:`, err);
          setProject((prev) => ({
            ...prev,
            media: prev.media.map((m) =>
              m.id === targetAsset.id
                ? { ...m, analysis: { analyzed: false, analyzing: false, error: errMsg } }
                : m
            ),
          }));
        }
      }
    } finally {
      setIsPreparing(false);
      setPreparationProgress(null);
      await releaseVisionModel();
    }
  }, [project.media]);

  // Voiceover Volume & Mute Controls
  const setVoiceoverVolume = useCallback((volume: number) => {
    setProject((prev) => {
      if (!prev.voiceover) return prev;
      return {
        ...prev,
        voiceover: { ...prev.voiceover, volume: Math.max(0, Math.min(1, volume)) },
      };
    });
    setIsDirty(true);
  }, []);

  const toggleVoiceoverMute = useCallback(() => {
    setProject((prev) => {
      if (!prev.voiceover) return prev;
      return {
        ...prev,
        voiceover: { ...prev.voiceover, isMuted: !prev.voiceover.isMuted },
      };
    });
    setIsDirty(true);
  }, []);

  // Add uploaded media assets
  const addMediaAssets = useCallback(async (files: FileList | File[], targetFolderId?: string) => {
    const activeMode = modeRef.current;
    const activeSession = sessionTokenRef.current;
    const fileArray = Array.from(files);
    const newAssets: MediaAsset[] = [];

    for (const file of fileArray) {
      const ext = file.name.split('.').pop()?.toLowerCase() || '';
      const isVideo = file.type.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(ext);
      const isImage = file.type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg'].includes(ext);
      const isAudio = file.type.startsWith('audio/') || ['mp3', 'wav', 'aac', 'ogg', 'm4a'].includes(ext);

      if (!isVideo && !isImage && !isAudio) continue;

      const mediaType = isVideo ? 'video' : isImage ? 'image' : 'audio';
      const url = URL.createObjectURL(file);
      const id = `media_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      // Persist binary blob into IndexedDB under the active mode
      try {
        await saveMediaBlob(id, file, file.name, mediaType, activeMode);
      } catch (e) {
        console.warn(`Failed to persist blob for ${file.name}:`, e);
      }

      let width = 1920;
      let height = 1080;
      let duration = isImage ? 5 : 0;

      if (isImage) {
        try {
          const img = new Image();
          await new Promise<void>((resolve) => {
            img.onload = () => {
              width = img.naturalWidth || 1920;
              height = img.naturalHeight || 1080;
              resolve();
            };
            img.onerror = () => resolve();
            img.src = url;
          });
        } catch {
          // fallback
        }
      } else if (isVideo) {
        try {
          const vid = document.createElement('video');
          vid.preload = 'metadata';
          await new Promise<void>((resolve) => {
            vid.onloadedmetadata = () => {
              duration = vid.duration || 5;
              width = vid.videoWidth || 1920;
              height = vid.videoHeight || 1080;
              resolve();
            };
            vid.onerror = () => resolve();
            vid.src = url;
          });
        } catch {
          // fallback
        }
      } else if (isAudio) {
        try {
          const aud = document.createElement('audio');
          aud.preload = 'metadata';
          await new Promise<void>((resolve) => {
            aud.onloadedmetadata = () => {
              duration = aud.duration || 5;
              resolve();
            };
            aud.onerror = () => resolve();
            aud.src = url;
          });
        } catch {
          // fallback
        }
      }

      const { ratio, label } = classifyAspectRatio(width, height);

      newAssets.push({
        id,
        name: file.name,
        type: mediaType,
        url,
        file,
        width,
        height,
        duration: Math.max(0.1, duration),
        aspectRatio: ratio,
        aspectRatioLabel: label,
        size: file.size,
        thumbnailUrl: isImage ? url : undefined,
        folderIds: targetFolderId ? [targetFolderId] : undefined,
        createdAt: Date.now(),
      });
    }

    if (sessionTokenRef.current !== activeSession || modeRef.current !== activeMode) {
      for (const a of newAssets) {
        safeRevokeObjectURL(a.url);
        deleteMediaBlob(a.id, activeMode).catch(() => {});
      }
      return;
    }

    if (newAssets.length > 0) {
      setProject((prev) => ({
        ...prev,
        media: [...prev.media, ...newAssets],
        updatedAt: new Date().toISOString(),
      }));
      setIsDirty(true);

      // Extract quick video thumbnails for preview in media pool
      for (const newAsset of newAssets) {
        if (newAsset.type === 'video') {
          captureVideoThumbnail(newAsset.url).then((thumb) => {
            if (thumb && sessionTokenRef.current === activeSession) {
              setProject((prev) => ({
                ...prev,
                media: prev.media.map((m) =>
                  m.id === newAsset.id ? { ...m, thumbnailUrl: thumb } : m
                ),
              }));
            }
          });
        }
      }

      // Trigger automatic background analysis for newly imported visual assets sequentially
      const visualAssets = newAssets.filter((a) => a.type === 'video' || a.type === 'image');
      if (visualAssets.length > 0) {
        (async () => {
          try {
            for (const newAsset of visualAssets) {
              if (sessionTokenRef.current !== activeSession) break;
              try {
                // Avoid analyzing if already analyzed
                let isAlreadyAnalyzed = false;
                setProject((prev) => {
                  const current = prev.media.find((m) => m.id === newAsset.id);
                  if (current?.analysis?.analyzed) {
                    isAlreadyAnalyzed = true;
                    return prev;
                  }
                  return {
                    ...prev,
                    media: prev.media.map((m) =>
                      m.id === newAsset.id
                        ? { ...m, analysis: { ...(m.analysis || {}), analyzed: false, analyzing: true } }
                        : m
                    ),
                  };
                });

                if (isAlreadyAnalyzed) continue;

                const analysisResult = await analyzeMediaAsset(newAsset);

                setProject((prev) => {
                  const exists = prev.media.some((m) => m.id === newAsset.id);
                  if (!exists) return prev;

                  return {
                    ...prev,
                    media: prev.media.map((m) =>
                      m.id === newAsset.id ? { ...m, analysis: analysisResult } : m
                    ),
                    updatedAt: new Date().toISOString(),
                  };
                });
                setIsDirty(true);
              } catch (err: unknown) {
                const errMsg = err instanceof Error ? err.message : 'Automatic analysis failed';
                console.warn(`Automatic background analysis failed for ${newAsset.name}:`, err);
                setProject((prev) => {
                  const exists = prev.media.some((m) => m.id === newAsset.id);
                  if (!exists) return prev;

                  return {
                    ...prev,
                    media: prev.media.map((m) =>
                      m.id === newAsset.id
                        ? { ...m, analysis: { ...(m.analysis || {}), analyzed: false, analyzing: false, error: errMsg } }
                        : m
                    ),
                  };
                });
              }
            }
          } finally {
            await releaseVisionModel();
          }
        })();
      }
    }
  }, []);

  const addNativeMediaAssets = useCallback(async (assets: any[], targetFolderId?: string) => {
    const newAssets: MediaAsset[] = [];
    for (const asset of assets) {
      const isVideo = asset.mimeType?.startsWith('video/');
      const isImage = asset.mimeType?.startsWith('image/');
      
      const mediaType = isVideo ? 'video' : isImage ? 'image' : 'audio';
      const id = `media_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      
      let width = asset.width || 1920;
      let height = asset.height || 1080;
      let duration = asset.duration || (isImage ? 5 : 0);
      
      const { ratio, label } = classifyAspectRatio(width, height);
      
      newAssets.push({
        id,
        name: asset.name || 'imported_media',
        type: mediaType,
        url: asset.webPath,
        nativePath: asset.nativePath,
        width,
        height,
        duration: Math.max(0.1, duration),
        aspectRatio: ratio,
        aspectRatioLabel: label,
        size: asset.size,
        thumbnailUrl: isImage ? asset.webPath : undefined,
        folderIds: targetFolderId ? [targetFolderId] : undefined,
        createdAt: Date.now(),
      });
    }

    if (newAssets.length > 0) {
      setProject((prev) => ({
        ...prev,
        media: [...prev.media, ...newAssets],
        updatedAt: new Date().toISOString(),
      }));
      setIsDirty(true);

      // Extract quick video thumbnails for preview in media pool
      for (const newAsset of newAssets) {
        if (newAsset.type === 'video') {
          captureVideoThumbnail(newAsset.url).then((thumb) => {
            if (thumb) {
              setProject((prev) => ({
                ...prev,
                media: prev.media.map((m) =>
                  m.id === newAsset.id ? { ...m, thumbnailUrl: thumb } : m
                ),
              }));
            }
          });
        }
      }

      const visualAssets = newAssets.filter((a) => a.type === 'video' || a.type === 'image');
      if (visualAssets.length > 0) {
        (async () => {
          try {
            for (const newAsset of visualAssets) {
              try {
                let isAlreadyAnalyzed = false;
                setProject((prev) => {
                  const current = prev.media.find((m) => m.id === newAsset.id);
                  if (current?.analysis?.analyzed) {
                    isAlreadyAnalyzed = true;
                    return prev;
                  }
                  return {
                    ...prev,
                    media: prev.media.map((m) =>
                      m.id === newAsset.id
                        ? { ...m, analysis: { ...(m.analysis || {}), analyzed: false, analyzing: true } }
                        : m
                    ),
                  };
                });

                if (isAlreadyAnalyzed) continue;
                const analysisResult = await analyzeMediaAsset(newAsset);

                setProject((prev) => {
                  const exists = prev.media.some((m) => m.id === newAsset.id);
                  if (!exists) return prev;
                  return {
                    ...prev,
                    media: prev.media.map((m) =>
                      m.id === newAsset.id ? { ...m, analysis: analysisResult } : m
                    ),
                    updatedAt: new Date().toISOString(),
                  };
                });
                setIsDirty(true);
              } catch (err: unknown) {
                const errMsg = err instanceof Error ? err.message : 'Automatic analysis failed';
                setProject((prev) => {
                  const exists = prev.media.some((m) => m.id === newAsset.id);
                  if (!exists) return prev;
                  return {
                    ...prev,
                    media: prev.media.map((m) =>
                      m.id === newAsset.id
                        ? { ...m, analysis: { ...(m.analysis || {}), analyzed: false, analyzing: false, error: errMsg } }
                        : m
                    ),
                  };
                });
              }
            }
          } finally {
            await releaseVisionModel();
          }
        })();
      }
    }
  }, []);

  // Folder Operations
  const createFolder = useCallback((name: string) => {
    const newFolder = createMediaFolder(name);
    setProject((prev) => ({
      ...prev,
      folders: [...(prev.folders || []), newFolder],
      updatedAt: new Date().toISOString(),
    }));
    setIsDirty(true);
    return newFolder;
  }, []);

  const renameFolder = useCallback((folderId: string, newName: string) => {
    setProject((prev) => ({
      ...prev,
      folders: renameMediaFolder(prev.folders || [], folderId, newName),
      updatedAt: new Date().toISOString(),
    }));
    setIsDirty(true);
  }, []);

  const deleteFolder = useCallback((folderId: string) => {
    saveHistory();
    setProject((prev) => ({
      ...prev,
      folders: deleteMediaFolder(prev.folders || [], folderId),
      media: cleanupDeletedFolderFromAssets(prev.media, folderId),
      updatedAt: new Date().toISOString(),
    }));
    setActiveFolderId((current) => (current === folderId ? null : current));
    setIsDirty(true);
  }, []);

  const assignMediaToFolder = useCallback((mediaId: string, folderId: string) => {
    setProject((prev) => ({
      ...prev,
      media: assignFolderHelper(prev.media, mediaId, folderId),
      updatedAt: new Date().toISOString(),
    }));
    setIsDirty(true);
  }, []);

  const removeMediaFromFolder = useCallback((mediaId: string, folderId: string) => {
    setProject((prev) => ({
      ...prev,
      media: removeFolderHelper(prev.media, mediaId, folderId),
      updatedAt: new Date().toISOString(),
    }));
    setIsDirty(true);
  }, []);

  const setMediaFolders = useCallback((mediaId: string, folderIds: string[]) => {
    setProject((prev) => ({
      ...prev,
      media: setFoldersHelper(prev.media, mediaId, folderIds),
      updatedAt: new Date().toISOString(),
    }));
    setIsDirty(true);
  }, []);

  const removeMediaAsset = useCallback((mediaId: string) => {
    const activeMode = modeRef.current;
    saveHistory();
    setProject((prev) => {
      const target = prev.media.find((m) => m.id === mediaId);
      if (target) {
        if (target.nativePath) {
          safeRemoveNativeMedia(target.nativePath, activeMode).catch(() => {});
        } else {
          deleteMediaBlob(mediaId, activeMode).catch(() => {});
        }
        if (target.url) {
          safeRevokeObjectURL(target.url);
        }
      }
      return {
        ...prev,
        media: prev.media.filter((m) => m.id !== mediaId),
        timeline: prev.timeline.filter((item) => item.mediaId !== mediaId),
      };
    });
    setSelectedMediaId((curr) => (curr === mediaId ? null : curr));
    setIsDirty(true);
  }, []);

  // Add media to timeline with safe duration clamping
  const addMediaToTimeline = useCallback((mediaId: string) => {
    saveHistory();
    setProject((prev) => {
      const asset = prev.media.find((m) => m.id === mediaId);
      if (!asset) return prev;

      const currentEnd = prev.timeline.reduce(
        (acc, item) => Math.max(acc, item.startTime + item.duration),
        0
      );
      const itemDuration =
        asset.type === 'image'
          ? 5.0
          : Math.max(0.1, Math.min(5.0, asset.duration || 5.0));

      const newItem: TimelineItem = {
        id: `clip_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        mediaId: asset.id,
        trackIndex: 0,
        startTime: currentEnd,
        duration: itemDuration,
        sourceStart: 0,
        sourceDuration: itemDuration,
        transform: JSON.parse(
          JSON.stringify(
            createDefaultTransform(asset.width, asset.height, getResolutionAspectRatio(prev.resolution))
          )
        ),
      };

      return {
        ...prev,
        timeline: [...prev.timeline, newItem],
      };
    });
    setIsDirty(true);
  }, []);

  // Remove single clip (preserves individual clip positions)
  const removeTimelineItem = useCallback((itemId: string) => {
    saveHistory();
    setProject((prev) => ({
      ...prev,
      timeline: prev.timeline.filter((item) => item.id !== itemId),
    }));
    setSelectedItemId((curr) => (curr === itemId ? null : curr));
    setIsDirty(true);
  }, []);

  // Update item duration or sourceStart with strict safety clamping
  const updateTimelineItem = useCallback((itemId: string, updates: Partial<TimelineItem>) => {
      // NOTE: History is saved explicitly by the caller (e.g. on pointer down) to avoid continuous snapshots during drag
      setProject((prev) => {
      const index = prev.timeline.findIndex((item) => item.id === itemId);
      if (index === -1) return prev;

      const currentItem = prev.timeline[index];
      const asset = prev.media.find((m) => m.id === currentItem.mediaId);

      let clampedStartTime =
        updates.startTime !== undefined
          ? Math.max(0, updates.startTime)
          : currentItem.startTime;

      let clampedSourceStart =
        updates.sourceStart !== undefined
          ? Math.max(0, updates.sourceStart)
          : currentItem.sourceStart;

      let clampedDuration =
        updates.duration !== undefined
          ? Math.max(0.1, updates.duration)
          : currentItem.duration;

      // If video asset with known duration, clamp within available footage bounds
      if (asset && asset.type === 'video' && typeof asset.duration === 'number' && asset.duration > 0) {
        clampedSourceStart = Math.min(clampedSourceStart, Math.max(0, asset.duration - 0.1));
        const maxFootageAvailable = Math.max(0.1, asset.duration - clampedSourceStart);
        clampedDuration = Math.min(clampedDuration, maxFootageAvailable);
      }

      const updatedItem: TimelineItem = {
        ...currentItem,
        ...updates,
        startTime: clampedStartTime,
        sourceStart: clampedSourceStart,
        duration: clampedDuration,
        sourceDuration:
          updates.sourceDuration !== undefined
            ? Math.max(0.1, updates.sourceDuration)
            : clampedDuration,
        provenance: currentItem.provenance
          ? {
              ...currentItem.provenance,
              isManuallyEdited: true,
            }
          : undefined,
      };

      const updatedList = [...prev.timeline];
      updatedList[index] = updatedItem;

      return {
        ...prev,
        timeline: updatedList,
      };
    });
    setIsDirty(true);
  }, []);

  // Replace Media Asset for a specific visual timeline clip (preserves timing, transform, ordering, and voiceover)
  const replaceTimelineItemMedia = useCallback((timelineItemId: string, newMediaId: string) => {
    saveHistory();
    if (isPlaying) {
      setIsPlaying(false);
    }

    setProject((prev) => {
      const itemIndex = prev.timeline.findIndex((item) => item.id === timelineItemId);
      if (itemIndex === -1) {
        console.warn(`replaceTimelineItemMedia: Timeline item '${timelineItemId}' not found.`);
        return prev;
      }

      const currentItem = prev.timeline[itemIndex];
      // Self-replacement is a safe no-op
      if (currentItem.mediaId === newMediaId) {
        return prev;
      }

      const newAsset = prev.media.find((m) => m.id === newMediaId);
      if (!newAsset) {
        console.warn(`replaceTimelineItemMedia: Media asset '${newMediaId}' not found.`);
        return prev;
      }

      // Ensure new asset is a visual asset (video or image)
      if (newAsset.type !== 'video' && newAsset.type !== 'image') {
        console.warn(`replaceTimelineItemMedia: Cannot replace visual clip with non-visual media type '${newAsset.type}'.`);
        return prev;
      }

      // Preserve timeline start time and duration strictly
      const startTime = currentItem.startTime;
      const duration = currentItem.duration;

      // Calculate safe source start and duration bounds for replacement
      let sourceStart = currentItem.sourceStart || 0;
      let sourceDuration = duration;

      if (newAsset.type === 'video' && typeof newAsset.duration === 'number' && newAsset.duration > 0) {
        if (sourceStart + 0.1 > newAsset.duration) {
          sourceStart = 0;
        }
        sourceDuration = Math.min(duration, Math.max(0.1, newAsset.duration - sourceStart));
      } else {
        // Image asset: infinite footage
        sourceStart = 0;
        sourceDuration = duration;
      }

      // Preserve existing transform (scale, pan x/y, crop) while ensuring fitMode is cover and values are valid
      const existingTransform = currentItem.transform;
      const transform: TransformState = existingTransform
        ? {
            ...existingTransform,
            fitMode: 'cover',
            scale:
              typeof existingTransform.scale === 'number' &&
              !isNaN(existingTransform.scale) &&
              existingTransform.scale >= 0.1
                ? existingTransform.scale
                : 1.0,
            x: typeof existingTransform.x === 'number' && !isNaN(existingTransform.x) ? existingTransform.x : 0,
            y: typeof existingTransform.y === 'number' && !isNaN(existingTransform.y) ? existingTransform.y : 0,
            crop: existingTransform.crop || { x: 0, y: 0, width: 1, height: 1 },
          }
        : JSON.parse(
            JSON.stringify(
              createDefaultTransform(
                newAsset.width,
                newAsset.height,
                getResolutionAspectRatio(prev.resolution)
              )
            )
          );

      const updatedItem: TimelineItem = {
        ...currentItem,
        mediaId: newMediaId,
        startTime,
        duration,
        sourceStart,
        sourceDuration,
        transform,
        provenance: currentItem.provenance
          ? {
              ...currentItem.provenance,
              isManuallyEdited: true,
            }
          : undefined,
      };

      const updatedTimeline = [...prev.timeline];
      updatedTimeline[itemIndex] = updatedItem;

      return {
        ...prev,
        timeline: updatedTimeline,
        updatedAt: new Date().toISOString(),
      };
    });

    setIsDirty(true);
  }, [isPlaying]);

  // Generate AI Draft Timeline (Step 7)
  const generateAIDraft = useCallback(
    async (options: DraftOptions = {}) => {
      const currentProject = projectRef.current;
      if (
        !currentProject.voiceover ||
        !currentProject.voiceover.segments ||
        currentProject.voiceover.segments.length === 0
      ) {
        setDraftError(
          'Transcript segments are required to generate an AI draft. Please transcribe your voiceover first.'
        );
        return false;
      }

      if (currentProject.media.length === 0) {
        setDraftError(
          'Media assets are required to generate an AI draft. Please import and analyze media first.'
        );
        return false;
      }

      saveHistory();
      const activeSession = sessionTokenRef.current;
      const activeMode = modeRef.current;
      setIsGeneratingDraft(true);
      setDraftError(null);

      try {
        const result = await generateDraftTimeline(
          currentProject.voiceover.segments,
          currentProject.media,
          {
            folders: currentProject.folders || [],
            ...options,
          }
        );

        if (sessionTokenRef.current !== activeSession || modeRef.current !== activeMode) {
          return false;
        }

        setProject((prev) => {
          const nextProject: LongFormProject = {
            ...prev,
            timeline: normalizeDraftTimelineForResolution(
              result.timeline,
              prev.media,
              prev.resolution
            ),
            updatedAt: new Date().toISOString(),
          };
          projectRef.current = nextProject;
          return nextProject;
        });

        setDraftStats(result.stats);
        if (result.timeline.length > 0) {
          setSelectedItemId(result.timeline[0].id);
        }
        setIsDirty(true);
        return true;
      } catch (err: unknown) {
        if (sessionTokenRef.current === activeSession && modeRef.current === activeMode) {
          const msg = err instanceof Error ? err.message : 'Failed to generate AI draft.';
          setDraftError(msg);
        }
        return false;
      } finally {
        if (sessionTokenRef.current === activeSession && modeRef.current === activeMode) {
          setIsGeneratingDraft(false);
        }
      }
    },
    []
  );

  // Clear all timeline clips
  const clearTimeline = useCallback(() => {
    saveHistory();
    setProject((prev) => ({
      ...prev,
      timeline: [],
      updatedAt: new Date().toISOString(),
    }));
    setSelectedItemId(null);
    setDraftStats(null);
    setDraftError(null);
    setIsDirty(true);
  }, []);

  // Strict Per-Clip Transform Isolation
  const updateItemTransform = useCallback((itemId: string, transformUpdates: Partial<TransformState>) => {
    setProject((prev) => {
      const index = prev.timeline.findIndex((item) => item.id === itemId);
      if (index === -1) return prev;

      const currentItem = prev.timeline[index];
      const existingTransform = currentItem.transform || {
        fitMode: 'cover',
        scale: 1.0,
        x: 0,
        y: 0,
      };

      const existingCrop = existingTransform.crop || { x: 0, y: 0, width: 1, height: 1 };
      const updatedTransform: TransformState = {
        ...existingTransform,
        ...transformUpdates,
        crop: {
          ...existingCrop,
          ...(transformUpdates.crop || {}),
        },
      };

      // Ensure no NaN values in transform coordinates or scale
      if (
        typeof updatedTransform.scale !== 'number' ||
        isNaN(updatedTransform.scale) ||
        updatedTransform.scale < 0.1
      ) {
        updatedTransform.scale = 1.0;
      }
      if (typeof updatedTransform.x !== 'number' || isNaN(updatedTransform.x)) {
        updatedTransform.x = 0;
      }
      if (typeof updatedTransform.y !== 'number' || isNaN(updatedTransform.y)) {
        updatedTransform.y = 0;
      }

      // Deep clone item to guarantee independent framing isolation
      const updatedList = [...prev.timeline];
      updatedList[index] = {
        ...currentItem,
        transform: updatedTransform,
        provenance: currentItem.provenance
          ? {
              ...currentItem.provenance,
              isManuallyEdited: true,
            }
          : undefined,
      };

      return {
        ...prev,
        timeline: updatedList,
      };
    });
    setIsDirty(true);
  }, []);

  const reorderTimelineItems = useCallback((newItems: TimelineItem[]) => {
    saveHistory();
    const sanitized = newItems.map((item) => ({
      ...item,
      startTime: Math.max(0, item.startTime),
      duration: Math.max(0.1, item.duration),
      sourceStart: Math.max(0, item.sourceStart || 0),
      provenance: item.provenance
        ? {
            ...item.provenance,
            isManuallyEdited: true,
          }
        : undefined,
    }));

    setProject((prev) => ({
      ...prev,
      timeline: sanitized,
    }));
    setIsDirty(true);
  }, []);

  const activeTimelineItem =
    project.timeline.find(
      (item) => currentTime >= item.startTime && currentTime < item.startTime + item.duration
    ) ||
    (project.timeline.length > 0 && currentTime >= visualDuration
      ? project.timeline[project.timeline.length - 1]
      : null);

  const selectedTimelineItem = project.timeline.find((item) => item.id === selectedItemId) || null;

  const effectiveTimelineItem = isPlaying
    ? activeTimelineItem
    : selectedTimelineItem || activeTimelineItem;

  const effectiveMediaAsset = effectiveTimelineItem
    ? project.media.find((m) => m.id === effectiveTimelineItem.mediaId) || null
    : null;

  const selectedMediaAsset = selectedTimelineItem
    ? project.media.find((m) => m.id === selectedTimelineItem.mediaId) || null
    : null;

  const currentlyInspectedMedia = project.media.find((m) => m.id === selectedMediaId) || null;

  // Prepare Project (Preparation Pipeline only)
  const prepareProject = useCallback(async () => {
    const activeSession = sessionTokenRef.current;
    const activeMode = modeRef.current;
    setIsPreparing(true);
    setPreparationError(null);

    try {
      const result: PreparationResult = await prepareProjectPipeline(
        projectRef.current,
        (progress) => {
          if (sessionTokenRef.current === activeSession && modeRef.current === activeMode) {
            setPreparationProgress(progress);
          }
        }
      );

      if (sessionTokenRef.current !== activeSession || modeRef.current !== activeMode) {
        return false;
      }

      if (result.updatedVoiceover || result.updatedMedia) {
        setProject((prev) => {
          const nextProject: LongFormProject = {
            ...prev,
            voiceover: result.updatedVoiceover || prev.voiceover,
            media: result.updatedMedia || prev.media,
            updatedAt: new Date().toISOString(),
          };
          projectRef.current = nextProject;
          return nextProject;
        });
        setIsDirty(true);
      }

      if (!result.success && result.errors.length > 0) {
        setPreparationError(result.errors.join(' • '));
        return false;
      }
      return result.success;
    } catch (err: any) {
      if (sessionTokenRef.current === activeSession && modeRef.current === activeMode) {
        const msg = err.message || 'Preparation pipeline failed';
        setPreparationError(msg);
      }
      return false;
    } finally {
      if (sessionTokenRef.current === activeSession && modeRef.current === activeMode) {
        setIsPreparing(false);
      }
    }
  }, []);

  // Single-Tap One-Click Build Workflow (Preparation/Transcription -> Semantic Draft)
  const buildVideo = useCallback(
    async (draftOptions: DraftOptions = {}): Promise<BuildVideoWorkflowResult> => {
      const activeSession = sessionTokenRef.current;
      const activeMode = modeRef.current;

      return runBuildVideoWorkflow({
        getProject: () => projectRef.current,
        isActive: () =>
          sessionTokenRef.current === activeSession && modeRef.current === activeMode,
        isBuildInFlight: () => isBuildInFlightRef.current,
        setBuildInFlight: (inFlight) => {
          if (sessionTokenRef.current === activeSession && modeRef.current === activeMode) {
            isBuildInFlightRef.current = inFlight;
          }
        },
        setIsPreparing,
        setPreparationProgress,
        setPreparationError,
        setIsGeneratingDraft,
        setDraftError,
        setDraftStats,
        setSelectedItemId,
        setIsDirty,
        saveHistory: () => {
          setPast((p) => {
            const pNew = [...p, JSON.parse(JSON.stringify(projectRef.current))];
            if (pNew.length > 30) return pNew.slice(pNew.length - 30);
            return pNew;
          });
          setFuture([]);
        },
        applyPreparedProject: (updatedVoiceover, updatedMedia) => {
          const prev = projectRef.current;
          const nextProject: LongFormProject = {
            ...prev,
            voiceover: updatedVoiceover || prev.voiceover,
            media: updatedMedia || prev.media,
            updatedAt: new Date().toISOString(),
          };
          projectRef.current = nextProject;
          setProject(nextProject);
          return nextProject;
        },
        applyGeneratedTimeline: (timeline) => {
          const prev = projectRef.current;
          const nextProject: LongFormProject = {
            ...prev,
            timeline: normalizeDraftTimelineForResolution(
              timeline,
              prev.media,
              prev.resolution
            ),
            updatedAt: new Date().toISOString(),
          };
          projectRef.current = nextProject;
          setProject(nextProject);
        },
        draftOptions,
      });
    },
    []
  );

  // Relink a specific single Media Asset with a replacement file
  const relinkSingleMediaAsset = useCallback((mediaId: string, file: File) => {
    const activeMode = modeRef.current;
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const isVideo = file.type.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(ext);
    const isImage = file.type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg'].includes(ext);
    const mediaType = isVideo ? 'video' : isImage ? 'image' : 'audio';

    saveMediaBlob(mediaId, file, file.name, mediaType, activeMode).catch((e) =>
      console.warn('Failed to save relinked blob:', e)
    );

    setProject((prev) => {
      const targetIndex = prev.media.findIndex((m) => m.id === mediaId);
      if (targetIndex === -1) return prev;

      const updatedList = [...prev.media];
      const existing = updatedList[targetIndex];

      if (existing.url) {
        safeRevokeObjectURL(existing.url);
      }

      updatedList[targetIndex] = {
        ...existing,
        file,
        name: file.name,
        url: URL.createObjectURL(file),
      };

      return {
        ...prev,
        media: updatedList,
        updatedAt: new Date().toISOString(),
      };
    });
  }, []);

  // Relink Voiceover Audio with a replacement file (strictly preserves transcript segments)
  const relinkVoiceover = useCallback((file: File) => {
    const activeMode = modeRef.current;
    setProject((prev) => {
      if (!prev.voiceover) return prev;

      saveMediaBlob(prev.voiceover.id, file, file.name, 'audio', activeMode).catch((e) =>
        console.warn('Failed to save relinked voiceover blob:', e)
      );

      if (prev.voiceover.url) {
        safeRevokeObjectURL(prev.voiceover.url);
      }

      return {
        ...prev,
        voiceover: {
          ...prev.voiceover,
          file,
          name: file.name,
          url: URL.createObjectURL(file),
        },
        updatedAt: new Date().toISOString(),
      };
    });
  }, []);

  // Batch Relink Local Media Files to imported project
  const relinkMediaFiles = useCallback(async (files: FileList | File[]) => {
    const activeMode = modeRef.current;
    const fileList = Array.from(files);
    const exactNameMap = new Map<string, File>();
    const lowerNameMap = new Map<string, File>();

    for (const f of fileList) {
      exactNameMap.set(f.name, f);
      lowerNameMap.set(f.name.toLowerCase(), f);
    }

    setProject((prev) => {
      let updatedVoiceover = prev.voiceover;
      if (updatedVoiceover) {
        let matchedVoFile: File | undefined = exactNameMap.get(updatedVoiceover.name);
        if (!matchedVoFile) {
          matchedVoFile = lowerNameMap.get(updatedVoiceover.name.toLowerCase());
        }
        if (!matchedVoFile) {
          matchedVoFile = fileList.find(
            (f) => f.name.startsWith(updatedVoiceover!.id) || f.name.includes(updatedVoiceover!.name)
          );
        }
        if (matchedVoFile) {
          saveMediaBlob(updatedVoiceover.id, matchedVoFile, matchedVoFile.name, 'audio', activeMode).catch(() => {});
          if (updatedVoiceover.url) {
            safeRevokeObjectURL(updatedVoiceover.url);
          }
          updatedVoiceover = {
            ...updatedVoiceover,
            file: matchedVoFile,
            name: matchedVoFile.name,
            url: URL.createObjectURL(matchedVoFile),
          };
        }
      }

      const updatedMedia = prev.media.map((m) => {
        let matchedFile: File | undefined = exactNameMap.get(m.name);
        if (!matchedFile) {
          matchedFile = lowerNameMap.get(m.name.toLowerCase());
        }
        if (!matchedFile) {
          matchedFile = fileList.find((f) => f.name.startsWith(m.id) || f.name.includes(m.name));
        }

        if (matchedFile) {
          saveMediaBlob(m.id, matchedFile, matchedFile.name, m.type, activeMode).catch(() => {});
          if (m.url) {
            safeRevokeObjectURL(m.url);
          }
          return {
            ...m,
            file: matchedFile,
            name: matchedFile.name,
            url: URL.createObjectURL(matchedFile),
          };
        }
        return m;
      });

      return {
        ...prev,
        voiceover: updatedVoiceover,
        media: updatedMedia,
        updatedAt: new Date().toISOString(),
      };
    });
  }, []);

  const markSaved = useCallback(() => {
    setIsDirty(false);
  }, []);

  const importProject = useCallback((imported: LongFormProject) => {
    const activeMode = modeRef.current;
    const normalizedResult = normalizeImportedProjectForMode(imported, activeMode);
    if (!normalizedResult.ok) {
      console.warn('Rejected project import due to resolution/mode mismatch:', normalizedResult.error);
      return;
    }

    if (saveTimeoutRef.current) {
      window.clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    sessionTokenRef.current += 1;
    const normalized = normalizedResult.project;

    // Revoke previous media URLs before replacing
    setProject((prev) => {
      revokeProjectMediaUrls(prev);
      return normalized;
    });

    persistProjectForMode(normalized, activeMode).catch((e) =>
      console.warn('Failed to persist imported project:', e)
    );

    setPast([]);
    setFuture([]);
    setSelectedItemId(null);
    setSelectedMediaId(null);
    setActiveFolderId(null);
    currentTimeRef.current = 0;
    setCurrentTime(0);
    setIsPlaying(false);
    setDraftStats(null);
    setIsDirty(false);
  }, []);

  
  const saveHistory = useCallback(() => {
    setPast((p) => {
      const pNew = [...p, JSON.parse(JSON.stringify(projectRef.current))];
      if (pNew.length > 30) return pNew.slice(pNew.length - 30);
      return pNew;
    });
    setFuture([]);
  }, []);

  const undo = useCallback(() => {
    if (past.length === 0) return;
    setFuture((f) => [...f, JSON.parse(JSON.stringify(project))]);
    const previous = past[past.length - 1];
    setPast((p) => p.slice(0, -1));
    setProject(previous);
    setIsDirty(true);
  }, [past, project]);

  const redo = useCallback(() => {
    if (future.length === 0) return;
    setPast((p) => [...p, JSON.parse(JSON.stringify(project))]);
    const next = future[future.length - 1];
    setFuture((f) => f.slice(0, -1));
    setProject(next);
    setIsDirty(true);
  }, [future, project]);

  const resetProject = useCallback(() => {
    const activeMode = modeRef.current;
    if (saveTimeoutRef.current) {
      window.clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    isBuildInFlightRef.current = false;
    sessionTokenRef.current += 1;

    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current.src = '';
    }

    const previousSnapshot = projectRef.current;
    const freshProject = createInitialProjectForMode(activeMode);
    revokeProjectMediaUrls(previousSnapshot);

    const extraCandidateAssetIds = Array.from(collectProjectAssetIds(previousSnapshot));
    clearProjectLocal(activeMode, extraCandidateAssetIds).catch((e) =>
      console.warn('Failed to clear mode-scoped project from IndexedDB:', e)
    );
    for (const nativePath of collectProjectNativePaths(previousSnapshot)) {
      safeRemoveNativeMedia(nativePath, activeMode).catch(() => {});
    }

    projectRef.current = freshProject;
    setProject(freshProject);
    setPast([]);
    setFuture([]);
    setLastSavedTime(null);
    setSelectedItemId(null);
    setSelectedMediaId(null);
    setActiveFolderId(null);
    currentTimeRef.current = 0;
    setCurrentTime(0);
    setIsPlaying(false);
    setTranscriptionError(null);
    setDraftStats(null);
    setDraftError(null);
    setPreparationProgress(null);
    setPreparationError(null);
    setIsDirty(false);
    isHydratingRef.current = false;
    setIsHydrating(false);
  }, []);

  const toggleProjectFrame = useCallback((enabled?: boolean) => {
    setProject((prev) => {
      const normalizedFrame = normalizeFrameConfig(prev.frame, prev.resolution);
      const nextEnabled = typeof enabled === 'boolean' ? enabled : !normalizedFrame.enabled;
      return {
        ...prev,
        frame: {
          ...DEFAULT_BOLLYWOOD_FRAME,
          ...normalizedFrame,
          enabled: nextEnabled,
        },
        updatedAt: new Date().toISOString(),
      };
    });
    setIsDirty(true);
  }, []);

  const setProjectFrame = useCallback((frameConfig: ProjectFrameConfig) => {
    setProject((prev) => ({
      ...prev,
      frame: { ...frameConfig },
      updatedAt: new Date().toISOString(),
    }));
    setIsDirty(true);
  }, []);

  const resolvedFrame = normalizeFrameConfig(project.frame, project.resolution);

  return {
    mode,
    undo,
    redo,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    saveHistory,
    project,
    frame: resolvedFrame,
    isFrameEnabled: resolvedFrame.enabled,
    folders: project.folders || [],
    activeFolderId,
    setActiveFolderId,
    createFolder,
    renameFolder,
    deleteFolder,
    assignMediaToFolder,
    removeMediaFromFolder,
    setMediaFolders,
    voiceover: project.voiceover,
    isDirty,
    markSaved,
    isHydrating,
    isSavingLocal,
    lastSavedTime,
    selectedItemId,
    selectedMediaId,
    currentlyInspectedMedia,
    currentTime,
    isPlaying,
    timelineScale,
    totalDuration,
    visualDuration,
    activeTimelineItem,
    effectiveTimelineItem,
    selectedTimelineItem,
    effectiveMediaAsset,
    selectedMediaAsset,
    isTranscribing,
    transcriptionError,
    isGeneratingDraft,
    draftStats,
    draftError,
    isPreparing,
    preparationProgress,
    preparationError,
    prepareProject,
    buildVideo,
    relinkSingleMediaAsset,
    relinkVoiceover,
    relinkMediaFiles,
    setSelectedItemId,
    setSelectedMediaId,
    setCurrentTime: handleSeek,
    setIsPlaying,
    setTimelineScale,
    setVoiceoverAudio,
    removeVoiceoverAudio,
    transcribeVoiceover,
    updateTranscriptSegmentText,
    analyzeMedia,
    analyzeAllMedia,
    generateAIDraft,
    clearTimeline,
    setVoiceoverVolume,
    toggleVoiceoverMute,
    addMediaAssets,
    addNativeMediaAssets,
    addNativeVoiceover,
    removeMediaAsset,
    addMediaToTimeline,
    removeTimelineItem,
    updateTimelineItem,
    replaceTimelineItemMedia,
    updateItemTransform,
    reorderTimelineItems,
    toggleProjectFrame,
    setProjectFrame,
    importProject,
    resetProject,
    setProjectName: (name: string) => {
      setProject((p) => ({ ...p, name }));
      setIsDirty(true);
    },
  };
}

