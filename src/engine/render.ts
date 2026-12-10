import { LongFormProject, ProjectResolution, TimelineItem } from '../types/project';
import { DEFAULT_BOLLYWOOD_FRAME, HORIZONTAL_RESOLUTION, validateSupportedResolution } from './schema';
import { getRenderWorkerUrl } from '../config/workerConfig';
import { getBollywoodFrameBlob } from './frameAsset';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import NativeFFmpeg from './NativeFFmpeg';
import { buildSegmentCommand, buildConcatCommand } from './ffmpegBuilder';

export const RENDER_WORKER_URL = getRenderWorkerUrl();

import { isNativeAndroid } from '../platform/androidMedia';

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => resolve((reader.result as string).split(',')[1]);
    reader.readAsDataURL(blob);
  });
}

export const NATIVE_TIMELINE_GAP_THRESHOLD_SECONDS = 0.04;
const EMPTY_TIMELINE_FALLBACK_DURATION_SECONDS = 5.0;

export type NativeRenderSegment =
  | {
      isGap: true;
      startTime: number;
      duration: number;
    }
  | {
      isGap: false;
      item: TimelineItem;
      startTime: number;
      duration: number;
    };

export interface NativeRenderSegmentPlan {
  segments: NativeRenderSegment[];
  totalDuration: number;
}

/**
 * Plan chronological native render segments matching Python render_engine.py gap parity:
 * inserts black filler segments for leading, inter-clip, and trailing timeline gaps
 * exceeding 0.04s, and falls back to a 5.0s black segment if the timeline is empty.
 */
export function planNativeRenderSegments(
  project: Pick<LongFormProject, 'timeline' | 'voiceover'>
): NativeRenderSegmentPlan {
  const voiceoverDuration = Math.max(0, project.voiceover?.duration || 0);
  const timelineItems = project.timeline || [];

  let maxTimelineEnd = 0;
  for (const item of timelineItems) {
    const start = Math.max(0, item.startTime || 0);
    const dur = Math.max(0, item.duration || 0);
    if (start + dur > maxTimelineEnd) {
      maxTimelineEnd = start + dur;
    }
  }

  let totalDuration = Math.max(voiceoverDuration, maxTimelineEnd);
  if (totalDuration <= 0) {
    totalDuration = EMPTY_TIMELINE_FALLBACK_DURATION_SECONDS;
  }

  const sortedItems = [...timelineItems].sort(
    (a, b) => Math.max(0, a.startTime || 0) - Math.max(0, b.startTime || 0)
  );

  const segments: NativeRenderSegment[] = [];
  let currentTime = 0;

  for (const item of sortedItems) {
    const startTime = Math.max(0, item.startTime || 0);
    const duration = item.duration || 0;
    if (duration <= 0) {
      continue;
    }

    if (startTime - currentTime > NATIVE_TIMELINE_GAP_THRESHOLD_SECONDS) {
      const gapDuration = startTime - currentTime;
      segments.push({
        isGap: true,
        startTime: currentTime,
        duration: gapDuration,
      });
      currentTime += gapDuration;
    }

    segments.push({
      isGap: false,
      item,
      startTime,
      duration,
    });
    currentTime = startTime + duration;
  }

  if (totalDuration - currentTime > NATIVE_TIMELINE_GAP_THRESHOLD_SECONDS) {
    const trailingGap = totalDuration - currentTime;
    segments.push({
      isGap: true,
      startTime: currentTime,
      duration: trailingGap,
    });
    currentTime += trailingGap;
  }

  if (segments.length === 0) {
    segments.push({
      isGap: true,
      startTime: 0,
      duration: totalDuration,
    });
  }

  return { segments, totalDuration };
}

function resolveRenderResolution(project: LongFormProject): ProjectResolution {
  if (!project.resolution) {
    return { ...HORIZONTAL_RESOLUTION };
  }
  const check = validateSupportedResolution(project.resolution);
  if (!check.resolution) {
    throw new Error(check.error || 'Unsupported project resolution for rendering.');
  }
  return check.resolution;
}

export async function renderVideoNativeAndroid(
  project: LongFormProject,
  onProgress?: (progress: number, message: string) => void
): Promise<RenderJobResult> {
  try {
    const targetResolution = resolveRenderResolution(project);
    const targetWidth = targetResolution.width;
    const targetHeight = targetResolution.height;

    const cacheDir = await Filesystem.getUri({ directory: Directory.Cache, path: '' });
    const cacheBase = cacheDir.uri.replace(/^file:\/\//, '');

    onProgress?.(5, 'Preparing native rendering paths...');
    const outName = `longform_${Date.now()}.mp4`;
    const finalOut = `${cacheBase}/${outName}`;
    const concatTxtPath = `${cacheBase}/concat.txt`;

    const mediaMap = new Map<string, string>();
    for (const m of project.media) {
      if (m.nativePath) mediaMap.set(m.id, m.nativePath.replace(/^file:\/\//, ''));
    }

    const { segments, totalDuration } = planNativeRenderSegments(project);
    const segmentPaths: string[] = [];
    const totalSegments = segments.length;

    for (let i = 0; i < totalSegments; i++) {
      const segment = segments[i];
      const segmentOut = `${cacheBase}/segment_${i}.mp4`;
      segmentPaths.push(segmentOut);

      const segCmd = segment.isGap
        ? buildSegmentCommand({
            duration: segment.duration,
            outPath: segmentOut,
            targetWidth,
            targetHeight,
          })
        : (() => {
            const mediaNativePath = mediaMap.get(segment.item.mediaId);
            const mediaDef = project.media.find(m => m.id === segment.item.mediaId);
            return buildSegmentCommand({
              timelineItem: segment.item as any,
              mediaPath: mediaNativePath,
              duration: segment.duration,
              outPath: segmentOut,
              isImage: mediaDef?.type === 'image',
              width: mediaDef?.width,
              height: mediaDef?.height,
              targetWidth,
              targetHeight,
            });
          })();

      const args = segCmd[0] === 'ffmpeg' ? segCmd.slice(1) : segCmd;
      onProgress?.(10 + (i / totalSegments) * 50, `Rendering segment ${i + 1}/${totalSegments}...`);

      const result = await NativeFFmpeg.execute({ arguments: args });
      if (!result.success) {
        throw new Error(`Segment ${i} render failed: ${result.returnCode}\n${result.output}`);
      }
    }

    onProgress?.(65, 'Creating concatenation plan...');
    let concatData = '';
    for (const p of segmentPaths) {
      concatData += `file '${p}'\n`;
    }
    await Filesystem.writeFile({
      directory: Directory.Cache,
      path: 'concat.txt',
      data: concatData,
      encoding: Encoding.UTF8
    });

    let voPath: string | undefined;
    if (project.voiceover?.nativePath) {
      voPath = project.voiceover.nativePath.replace(/^file:\/\//, '');
    } else if (project.voiceover?.url) {
       try {
         const resp = await fetch(project.voiceover.url);
         const blob = await resp.blob();
         const b64 = await blobToBase64(blob);
         await Filesystem.writeFile({ directory: Directory.Cache, path: 'vo.wav', data: b64 });
         voPath = `${cacheBase}/vo.wav`;
       } catch (e) {
         console.warn('Could not process voiceover natively:', e);
       }
    }

    let framePath: string | undefined;
    const isVertical = targetResolution.aspectRatio === '9:16';
    const frameConfig = project.frame || (isVertical ? { enabled: false } : { enabled: true });
    if (frameConfig.enabled !== false) {
       try {
         const frameBlob = await getBollywoodFrameBlob(frameConfig.src);
         const b64 = await blobToBase64(frameBlob);
         await Filesystem.writeFile({ directory: Directory.Cache, path: 'frame.png', data: b64 });
         framePath = `${cacheBase}/frame.png`;
       } catch (e) {
         console.warn('Could not process frame overlay natively:', e);
       }
    }

    onProgress?.(70, 'Running final video assembly...');
    const concatCmd = buildConcatCommand({
      concatListPath: concatTxtPath,
      voiceoverPath: voPath,
      totalDuration: totalDuration,
      outPath: finalOut,
      frameConfig: {
        enabled: frameConfig.enabled !== false,
        id: frameConfig.id || '',
        name: frameConfig.name || '',
        src: frameConfig.src || ''
      },
      overlayAssetPath: framePath,
      targetWidth,
      targetHeight,
    });

    const finalArgs = concatCmd[0] === 'ffmpeg' ? concatCmd.slice(1) : concatCmd;
    const concatRes = await NativeFFmpeg.execute({ arguments: finalArgs });
    if (!concatRes.success) {
      throw new Error(`Concat render failed: ${concatRes.returnCode}\n${concatRes.output}`);
    }

    const stat = await Filesystem.stat({ directory: Directory.Cache, path: outName });
    onProgress?.(95, 'Saving to Android Gallery...');

    const galleryFilename = `AutoCut_${Date.now()}.mp4`;
    let mediaStoreUri = finalOut;
    try {
      if (typeof NativeFFmpeg.saveToGallery === 'function') {
        const mediaStoreRes = await NativeFFmpeg.saveToGallery({
          filePath: finalOut,
          filename: galleryFilename,
          relativePath: 'Movies/AutoCut/',
        });
        if (mediaStoreRes?.uri) {
          mediaStoreUri = mediaStoreRes.uri;
        }
      }
    } catch (e) {
      console.warn('Could not save to MediaStore:', e);
    }

    onProgress?.(100, 'Render complete!');

    return {
      success: true,
      outputPath: mediaStoreUri,
      downloadUrl: finalOut,
      filename: galleryFilename,
      width: targetWidth,
      height: targetHeight,
      fps: 30,
      duration: totalDuration,
      sizeBytes: stat.size,
      aspectRatio: targetResolution.aspectRatio,
      videoCodec: 'libx264',
      audioCodec: 'aac'
    };
  } catch (err) {
    console.error('renderVideoNativeAndroid failed:', err);
    throw err;
  }
}

export interface RenderHealth {
  status: string;
  service: string;
  engine: string;
  ffmpegAvailable: boolean;
  ffmpegVersion?: string;
  exportsDir?: string;
}

export interface RenderJobResult {
  success: boolean;
  outputPath: string;
  downloadUrl: string;
  filename: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  sizeBytes: number;
  aspectRatio: string;
  videoCodec: string;
  audioCodec: string;
}

export interface RenderJobStatus {
  jobId: string;
  status: 'rendering' | 'completed' | 'failed';
  progress: number;
  message: string;
  result?: RenderJobResult;
  error?: string;
}

/**
 * Checks if the local FFmpeg rendering worker is running.
 */
export async function checkRenderWorkerHealth(
  workerUrl: string = getRenderWorkerUrl()
): Promise<RenderHealth | null> {
  if (isNativeAndroid()) {
    return {
      status: 'ok',
      service: 'android-native-renderer',
      engine: 'ffmpegkit',
      ffmpegAvailable: true
    };
  }

  try {
    const res = await fetch(`${workerUrl}/health`, { method: 'GET' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Saves a completed native video file to the Android MediaStore under Movies/AutoCut/.
 */
export async function saveVideoToMediaStore(
  filePath: string,
  filename?: string
): Promise<{ success: boolean; uri: string; filename: string; relativePath: string }> {
  if (isNativeAndroid() && typeof NativeFFmpeg.saveToGallery === 'function') {
    return NativeFFmpeg.saveToGallery({
      filePath,
      filename,
      relativePath: 'Movies/AutoCut/',
    });
  }

  return {
    success: true,
    uri: filePath,
    filename: filename || `AutoCut_${Date.now()}.mp4`,
    relativePath: 'Movies/AutoCut/',
  };
}

/**
 * Opens the native Android share sheet for a rendered video using its MediaStore URI.
 */
export async function shareRenderedVideoNativeAndroid(
  uri: string,
  filename?: string,
  title?: string
): Promise<{ success: boolean }> {
  if (!isNativeAndroid()) {
    throw new Error('Native sharing is only available on Android');
  }

  if (!uri || !uri.startsWith('content://')) {
    throw new Error('Invalid MediaStore URI. The video must be exported to Gallery before sharing.');
  }

  if (typeof NativeFFmpeg.shareVideo !== 'function') {
    throw new Error('Native share plugin method is not available');
  }

  return NativeFFmpeg.shareVideo({
    uri,
    filename,
    title: title || filename || 'Share Video',
  });
}

/**
 * Saves a native rendered file from the app's cache directory to the public Documents directory.
 */
export async function saveNativeRenderOutput(filename: string): Promise<string> {
  const safeName = `exported_${Date.now()}_${filename}`;
  await Filesystem.copy({
    from: filename,
    directory: Directory.Cache,
    to: safeName,
    toDirectory: Directory.Documents,
  });
  return safeName;
}

/**
 * Initiates video rendering by bundling project data and local media files to the local worker.
 */
export async function requestVideoRender(
  project: LongFormProject,
  onProgress?: (progress: number, message: string) => void,
  options: { workerUrl?: string } = {}
): Promise<RenderJobResult> {
  // Android must always use the native FFmpeg renderer — the desktop Python
  // render worker is never available on a physical device.  Assets without a
  // nativePath are safely handled as black-gap segments by ffmpegBuilder.
  if (isNativeAndroid()) {
    return renderVideoNativeAndroid(project, onProgress);
  }

  const targetResolution = resolveRenderResolution(project);

  const workerUrl = options.workerUrl || getRenderWorkerUrl();

  // 1. Verify worker is online
  const health = await checkRenderWorkerHealth(workerUrl);
  if (!health || !health.ffmpegAvailable) {
    throw new Error(`Local FFmpeg Render Worker is offline on ${workerUrl}. Run python server/render_server.py`);
  }

  onProgress?.(5, 'Packaging project timeline & media files...');

  const formData = new FormData();

  const frameConfig = project.frame
    ? project.frame.enabled
      ? {
          enabled: true,
          id: project.frame.id || DEFAULT_BOLLYWOOD_FRAME.id,
          name: project.frame.name || DEFAULT_BOLLYWOOD_FRAME.name,
          src: project.frame.src || DEFAULT_BOLLYWOOD_FRAME.src,
        }
      : {
          enabled: false,
          ...(project.frame.id ? { id: project.frame.id } : {}),
          ...(project.frame.name ? { name: project.frame.name } : {}),
          ...(project.frame.src ? { src: project.frame.src } : {}),
        }
    : targetResolution.aspectRatio === '9:16'
      ? { enabled: false }
      : { ...DEFAULT_BOLLYWOOD_FRAME };

  // Attach sanitized project metadata
  const projectPayload = {
    version: project.version,
    id: project.id,
    name: project.name,
    resolution: targetResolution,
    fps: project.fps,
    timeline: project.timeline,
    media: project.media.map((m) => ({
      id: m.id,
      name: m.name,
      type: m.type,
      width: m.width,
      height: m.height,
      duration: m.duration,
      aspectRatio: m.aspectRatio,
    })),
    voiceover: project.voiceover
      ? {
          id: project.voiceover.id,
          name: project.voiceover.name,
          duration: project.voiceover.duration,
          volume: project.voiceover.volume,
          isMuted: project.voiceover.isMuted,
        }
      : undefined,
    frame: frameConfig,
  };

  formData.append('project_json', JSON.stringify(projectPayload));

  // Attach frame overlay PNG if frame is enabled
  if (frameConfig.enabled) {
    try {
      const frameBlob = await getBollywoodFrameBlob(frameConfig.src);
      formData.append('frame_overlay', frameBlob, 'pip.png');
      console.log('FRAME DEBUG CLIENT', {
        enabled: true,
        frameConfig,
        overlayBlobExists: Boolean(frameBlob),
        overlayBlobSize: frameBlob.size,
        overlayBlobType: frameBlob.type,
        formDataContainsFrameOverlay: formData.has('frame_overlay'),
      });
    } catch (e) {
      console.error('Failed to attach frame overlay blob to render request:', e);
      throw new Error(`Persistent frame is enabled, but the frame overlay asset could not be loaded: ${e}`);
    }
  }

  // Attach voiceover file
  if (project.voiceover) {
    if (project.voiceover.file) {
      formData.append('voiceover', project.voiceover.file, project.voiceover.name || 'voiceover.wav');
    } else if (project.voiceover.url) {
      try {
        const resp = await fetch(project.voiceover.url);
        const blob = await resp.blob();
        formData.append('voiceover', blob, project.voiceover.name || 'voiceover.wav');
      } catch (e) {
        console.warn('Could not fetch voiceover blob for rendering:', e);
      }
    }
  }

  // Attach all media files used in timeline or project
  const usedMediaIds = new Set(project.timeline.map((item) => item.mediaId));
  for (const asset of project.media) {
    // Only upload assets that are actually used in the timeline
    if (!usedMediaIds.has(asset.id)) continue;

    if (asset.file) {
      // Use asset.id as prefix or name so server maps accurately
      formData.append('media_files', asset.file, `${asset.id}_${asset.name}`);
    } else if (asset.url) {
      try {
        const resp = await fetch(asset.url);
        const blob = await resp.blob();
        formData.append('media_files', blob, `${asset.id}_${asset.name}`);
      } catch (e) {
        console.warn(`Could not fetch blob for asset ${asset.name}:`, e);
      }
    }
  }

  onProgress?.(10, 'Submitting render job to local FFmpeg worker...');

  const startResp = await fetch(`${workerUrl}/render/multipart`, {
    method: 'POST',
    body: formData,
  });

  if (!startResp.ok) {
    const errText = await startResp.text();
    throw new Error(`Failed to queue render job: ${errText}`);
  }

  const { jobId } = await startResp.json();
  if (!jobId) {
    throw new Error('Render worker did not return a jobId');
  }

  // Poll until job completes
  while (true) {
    await new Promise((r) => setTimeout(r, 600));
    const statusResp = await fetch(`${workerUrl}/jobs/${jobId}`);
    if (!statusResp.ok) {
      throw new Error(`Failed to check job status: HTTP ${statusResp.status}`);
    }

    const jobData: RenderJobStatus = await statusResp.json();

    if (jobData.status === 'rendering') {
      onProgress?.(jobData.progress || 20, jobData.message || 'Rendering video frames with FFmpeg...');
    } else if (jobData.status === 'completed') {
      if (!jobData.result) {
        throw new Error('Render completed but no result was returned');
      }
      onProgress?.(100, 'Render complete!');
      return jobData.result;
    } else if (jobData.status === 'failed') {
      throw new Error(jobData.error || 'Video render failed in FFmpeg');
    }
  }
}
