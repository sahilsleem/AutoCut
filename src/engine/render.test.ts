import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { checkRenderWorkerHealth, planNativeRenderSegments, requestVideoRender } from './render';
import * as androidMedia from '../platform/androidMedia';
import { Filesystem } from '@capacitor/filesystem';
import NativeFFmpeg from './NativeFFmpeg';
import { getBollywoodFrameBlob } from './frameAsset';
import type { LongFormProject, TimelineItem } from '../types/project';

// Mock the androidMedia module
vi.mock('../platform/androidMedia', () => ({
  isNativeAndroid: vi.fn(),
}));

// Mock Capacitor Filesystem so renderVideoNativeAndroid can execute without a real device
vi.mock('@capacitor/filesystem', () => {
  const getUriFn = vi.fn().mockResolvedValue({ uri: 'file:///data/data/com.longformai.app/cache' });
  const writeFileFn = vi.fn().mockResolvedValue({});
  const statFn = vi.fn().mockResolvedValue({ size: 1024 });
  return {
    Filesystem: {
      getUri: getUriFn,
      writeFile: writeFileFn,
      stat: statFn,
        copy: vi.fn(),
    },
    Directory: { Cache: 'CACHE', Data: 'DATA', Documents: 'DOCUMENTS' },
    Encoding: { UTF8: 'utf8' },
  };
});

// Mock NativeFFmpeg so segment/concat calls succeed without a real device
vi.mock('./NativeFFmpeg', () => ({
  default: {
    execute: vi.fn().mockResolvedValue({ success: true, returnCode: 0, cancel: false, output: '' }),
    saveToGallery: vi.fn().mockResolvedValue({ success: true, uri: 'content://media/external/video/media/1', filename: 'test.mp4', relativePath: 'Movies/LongFormAI/' }),
    shareVideo: vi.fn().mockResolvedValue({ success: true }),
  },
}));

// Mock frameAsset to avoid real fetch for the frame overlay
vi.mock('./frameAsset', () => ({
  getBollywoodFrameBlob: vi.fn().mockResolvedValue(new Blob(['fake'], { type: 'image/png' })),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal project with NO nativePath on any asset — the exact scenario that triggered the bug */
function makeProjectWithoutNativePaths(): LongFormProject {
  return {
    version: '1.0',
    id: 'test_project',
    name: 'Test Project',
    resolution: { width: 1920, height: 1080, aspectRatio: '16:9' },
    fps: 30,
    media: [
      {
        id: 'media_1',
        name: 'clip.mp4',
        type: 'video',
        url: 'blob:http://localhost/fake',
        // nativePath is intentionally ABSENT
        width: 1920,
        height: 1080,
        duration: 5,
        aspectRatio: '16:9',
      },
    ],
    timeline: [
      {
        id: 'item_1',
        mediaId: 'media_1',
        trackIndex: 0,
        startTime: 0,
        duration: 5,
        sourceStart: 0,
        sourceDuration: 5,
      },
    ],
    folders: [],
    frame: { enabled: false, id: '', name: '', src: '' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as unknown as LongFormProject;
}

/** Project with nativePath set — the normal native-import scenario */
function makeProjectWithNativePaths(): LongFormProject {
  const p = makeProjectWithoutNativePaths();
  p.media[0].nativePath = 'file:///data/data/com.longformai.app/files/media_abc.mp4';
  return p;
}

// ---------------------------------------------------------------------------
// checkRenderWorkerHealth
// ---------------------------------------------------------------------------

describe('checkRenderWorkerHealth', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('Android: checkRenderWorkerHealth() -> ffmpegAvailable === true without fetch', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(true);

    const health = await checkRenderWorkerHealth();

    expect(health).toEqual({
      status: 'ok',
      service: 'android-native-renderer',
      engine: 'ffmpegkit',
      ffmpegAvailable: true,
    });
  });

  it('Desktop/browser: existing Python worker health behavior remains unchanged', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(false);

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 'ok',
        service: 'python-render-worker',
        engine: 'ffmpeg',
        ffmpegAvailable: true,
      }),
    });

    const health = await checkRenderWorkerHealth('http://127.0.0.1:8765');

    expect(health).toEqual({
      status: 'ok',
      service: 'python-render-worker',
      engine: 'ffmpeg',
      ffmpegAvailable: true,
    });

    expect(global.fetch).toHaveBeenCalledWith('http://127.0.0.1:8765/health', { method: 'GET' });
  });

  it('Desktop/browser: handles offline Python worker correctly', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(false);

    global.fetch = vi.fn().mockRejectedValue(new Error('Network offline'));

    const health = await checkRenderWorkerHealth('http://127.0.0.1:8765');

    expect(health).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// requestVideoRender — routing decision
// ---------------------------------------------------------------------------

describe('requestVideoRender routing', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    vi.resetAllMocks();
    originalFetch = globalThis.fetch;
    // Restore mocks that resetAllMocks clears
    vi.mocked(Filesystem.getUri).mockResolvedValue({ uri: 'file:///data/data/com.longformai.app/cache' });
    vi.mocked(Filesystem.writeFile).mockResolvedValue({} as any);
    vi.mocked(Filesystem.stat).mockResolvedValue({ size: 1024 } as any);
    vi.mocked(NativeFFmpeg.execute).mockResolvedValue({ success: true, returnCode: 0, cancel: false, output: '' });
    vi.mocked(getBollywoodFrameBlob).mockResolvedValue(new Blob(['fake'], { type: 'image/png' }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('Android + zero nativePath assets → native renderer is selected, no Python fetch', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(true);

    // Install a spy that should NEVER be called
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    const project = makeProjectWithoutNativePaths();
    const result = await requestVideoRender(project);

    // Should successfully complete via native renderer
    expect(result.success).toBe(true);

    // fetch must NOT have been called — no Python worker access
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('Android + nativePath assets → native renderer is selected', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(true);

    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    const project = makeProjectWithNativePaths();
    const result = await requestVideoRender(project);

    expect(result.success).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('Desktop/browser → uses Python render worker, not native renderer', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(false);

    // The full call sequence inside requestVideoRender on desktop:
    // 1. checkRenderWorkerHealth → fetch(workerUrl/health)
    // 2. fetch(asset.url) → resp.blob()  (for each media asset in timeline)
    // 3. fetch(workerUrl/render/multipart, POST) → { jobId }
    // 4. fetch(workerUrl/jobs/job_123) → completed result
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce({
        // 1. health check
        ok: true,
        json: async () => ({
          status: 'ok',
          service: 'python-render-worker',
          engine: 'ffmpeg',
          ffmpegAvailable: true,
        }),
      })
      .mockResolvedValueOnce({
        // 2. asset blob fetch
        ok: true,
        blob: async () => new Blob(['fake-video'], { type: 'video/mp4' }),
      })
      .mockResolvedValueOnce({
        // 3. POST /render/multipart
        ok: true,
        json: async () => ({ jobId: 'job_123' }),
      })
      .mockResolvedValueOnce({
        // 4. GET /jobs/job_123 → completed
        ok: true,
        json: async () => ({
          status: 'completed',
          progress: 100,
          message: 'Done',
          result: {
            success: true,
            outputPath: '/exports/out.mp4',
            downloadUrl: 'http://127.0.0.1:8765/exports/out.mp4',
            filename: 'out.mp4',
            width: 1920,
            height: 1080,
            fps: 30,
            duration: 5,
            sizeBytes: 2048,
            aspectRatio: '16:9',
            videoCodec: 'libx264',
            audioCodec: 'aac',
          },
        }),
      });

    const project = makeProjectWithoutNativePaths();
    const result = await requestVideoRender(project, undefined, {
      workerUrl: 'http://127.0.0.1:8765',
    });

    expect(result.success).toBe(true);
    expect(result.downloadUrl).toContain('127.0.0.1:8765');

    // Verify fetch was called (health + render POST + job poll)
    expect(globalThis.fetch).toHaveBeenCalled();
  });

  it('Desktop/browser offline → throws worker-offline error, not native fallback', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(false);

    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Connection refused'));

    const project = makeProjectWithoutNativePaths();

    await expect(
      requestVideoRender(project, undefined, { workerUrl: 'http://127.0.0.1:8765' })
    ).rejects.toThrow('Local FFmpeg Render Worker is offline');
  });
});

// ---------------------------------------------------------------------------
// saveNativeRenderOutput
// ---------------------------------------------------------------------------
import { saveNativeRenderOutput, shareRenderedVideoNativeAndroid } from './render';
import { Directory } from '@capacitor/filesystem';

describe('saveNativeRenderOutput', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('Copies the rendered video from Cache to Documents on Android', async () => {
    vi.mocked(Filesystem.copy).mockResolvedValue({} as any);
    
    const resultName = await saveNativeRenderOutput('longform_123.mp4');
    
    expect(resultName).toMatch(/^exported_\d+_longform_123\.mp4$/);
    expect(Filesystem.copy).toHaveBeenCalledWith({
      from: 'longform_123.mp4',
      directory: Directory.Cache,
      to: resultName,
      toDirectory: Directory.Documents
    });
  });
});

// ---------------------------------------------------------------------------
// shareRenderedVideoNativeAndroid
// ---------------------------------------------------------------------------
describe('shareRenderedVideoNativeAndroid', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('delegates to NativeFFmpeg.shareVideo when given a valid content:// URI on Android', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(true);
    vi.mocked(NativeFFmpeg.shareVideo).mockResolvedValue({ success: true });

    const result = await shareRenderedVideoNativeAndroid(
      'content://media/external_primary/video/media/12345',
      'LongFormAI_123.mp4',
      'Test Video'
    );

    expect(result.success).toBe(true);
    expect(NativeFFmpeg.shareVideo).toHaveBeenCalledWith({
      uri: 'content://media/external_primary/video/media/12345',
      filename: 'LongFormAI_123.mp4',
      title: 'Test Video',
    });
  });

  it('rejects if isNativeAndroid is false', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(false);

    await expect(
      shareRenderedVideoNativeAndroid('content://media/external/video/media/123')
    ).rejects.toThrow('Native sharing is only available on Android');
  });

  it('rejects if uri does not start with content://', async () => {
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(true);

    await expect(
      shareRenderedVideoNativeAndroid('/sdcard/test.mp4')
    ).rejects.toThrow('Invalid MediaStore URI');
  });
});

// ---------------------------------------------------------------------------
// Resolution propagation in Native Android Rendering (16:9 & 9:16)
// ---------------------------------------------------------------------------
describe('requestVideoRender resolution propagation on Android', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(true);
    vi.mocked(Filesystem.getUri).mockResolvedValue({ uri: 'file:///data/data/com.longformai.app/cache' });
    vi.mocked(Filesystem.writeFile).mockResolvedValue({} as any);
    vi.mocked(Filesystem.stat).mockResolvedValue({ size: 4096 } as any);
    vi.mocked(NativeFFmpeg.execute).mockResolvedValue({ success: true, returnCode: 0, cancel: false, output: '' });
    vi.mocked(NativeFFmpeg.saveToGallery).mockResolvedValue({
      success: true,
      uri: 'content://media/external/video/media/99',
      filename: 'AutoCut_vert.mp4',
      relativePath: 'Movies/AutoCut/',
    });
    vi.mocked(getBollywoodFrameBlob).mockResolvedValue(new Blob(['fake'], { type: 'image/png' }));
  });

  it('renders 9:16 vertical project at 1080x1920 without enabling 16:9 frame overlay', async () => {
    const project: LongFormProject = {
      version: '1.0',
      id: 'vert_render_proj',
      name: 'Vertical Render',
      resolution: { width: 1080, height: 1920, aspectRatio: '9:16' },
      fps: 30,
      media: [
        {
          id: 'm_land',
          name: 'land.mp4',
          type: 'video',
          url: '',
          nativePath: 'file:///data/data/com.longformai.app/files/land.mp4',
          width: 1920,
          height: 1080,
          duration: 5,
          aspectRatio: 16 / 9,
          aspectRatioLabel: '16:9 Native',
          createdAt: 1000,
        },
      ],
      timeline: [
        {
          id: 'clip_v1',
          mediaId: 'm_land',
          trackIndex: 0,
          startTime: 0,
          duration: 5,
          sourceStart: 0,
          sourceDuration: 5,
          transform: { x: 0, y: 0, scale: 1, fitMode: 'cover', crop: { x: 0.34, y: 0, width: 0.32, height: 1 } },
        },
      ],
      folders: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const result = await requestVideoRender(project);

    expect(result.success).toBe(true);
    expect(result.width).toBe(1080);
    expect(result.height).toBe(1920);
    expect(result.aspectRatio).toBe('9:16');

    expect(getBollywoodFrameBlob).not.toHaveBeenCalled();

    const calls = vi.mocked(NativeFFmpeg.execute).mock.calls;
    expect(calls.length).toBe(2); // 1 segment + 1 concat
    const segArgs = calls[0][0].arguments;
    const concatArgs = calls[1][0].arguments;

    expect(segArgs[segArgs.indexOf('-filter_complex') + 1]).toBe(
      '[0:v]scale=3414:1920:force_original_aspect_ratio=disable,crop=1080:1920:1167:0,setsar=1,fps=30,setpts=PTS-STARTPTS[outv]'
    );
    expect(concatArgs).not.toContain('-filter_complex');
  });

  it('renders 9:16 black gap/filler segment at 1080x1920 when media nativePath is absent', async () => {
    const project = makeProjectWithoutNativePaths();
    project.resolution = { width: 1080, height: 1920, aspectRatio: '9:16' };

    const result = await requestVideoRender(project);
    expect(result.width).toBe(1080);
    expect(result.height).toBe(1920);
    expect(result.aspectRatio).toBe('9:16');

    const segArgs = vi.mocked(NativeFFmpeg.execute).mock.calls[0][0].arguments;
    expect(segArgs).toContain('color=c=black:s=1080x1920:r=30:d=5');
  });

  it('defaults legacy project missing resolution to 1920x1080 (16:9)', async () => {
    const legacy = makeProjectWithNativePaths();
    delete (legacy as unknown as { resolution?: unknown }).resolution;

    const result = await requestVideoRender(legacy);
    expect(result.width).toBe(1920);
    expect(result.height).toBe(1080);
    expect(result.aspectRatio).toBe('16:9');

    const segArgs = vi.mocked(NativeFFmpeg.execute).mock.calls[0][0].arguments;
    expect(segArgs[segArgs.indexOf('-filter_complex') + 1]).toContain('crop=1920:1080:0:0');
  });

  it('rejects unsupported resolution on native render', async () => {
    const invalid = makeProjectWithNativePaths();
    (invalid as unknown as { resolution: unknown }).resolution = { width: 1280, height: 720, aspectRatio: '16:9' };

    await expect(requestVideoRender(invalid)).rejects.toThrow(/1920x1080|1080x1920/);
  });
});

// ---------------------------------------------------------------------------
// Native Android renderer timeline gap parity tests (Phase 2.1)
// ---------------------------------------------------------------------------

describe('Native Android renderer timeline gap parity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(androidMedia.isNativeAndroid).mockReturnValue(true);
    vi.mocked(NativeFFmpeg.execute).mockResolvedValue({
      success: true,
      returnCode: 0,
      cancel: false,
      output: '',
    });
    vi.mocked(NativeFFmpeg.saveToGallery).mockResolvedValue({
      success: true,
      uri: 'content://media/external/video/media/1',
      filename: 'test.mp4',
      relativePath: 'Movies/LongFormAI/',
    });
    vi.mocked(getBollywoodFrameBlob).mockResolvedValue(new Blob(['fake'], { type: 'image/png' }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeTimelineItem(
    id: string,
    startTime: number,
    duration: number,
    sourceStart = 0
  ): TimelineItem {
    return {
      id,
      mediaId: 'media_1',
      trackIndex: 0,
      startTime,
      duration,
      sourceStart,
      sourceDuration: 5,
      transform: {
        x: 0,
        y: 0,
        scale: 1,
        fitMode: 'cover',
        crop: { x: 0, y: 0, width: 1, height: 1 },
      },
    };
  }

  function getWrittenConcatTxt(): string {
    const writeCalls = vi.mocked(Filesystem.writeFile).mock.calls;
    const concatCall = writeCalls.find((call) => call[0].path === 'concat.txt');
    expect(concatCall).toBeDefined();
    return String(concatCall![0].data);
  }

  it('preserves existing contiguous horizontal behavior when there are no gaps', async () => {
    const project = makeProjectWithNativePaths();
    project.timeline = [
      makeTimelineItem('item_1', 0, 3, 0),
      makeTimelineItem('item_2', 3, 2, 3),
    ];

    const result = await requestVideoRender(project);
    expect(result.duration).toBe(5);
    expect(result.width).toBe(1920);
    expect(result.height).toBe(1080);

    const calls = vi.mocked(NativeFFmpeg.execute).mock.calls;
    expect(calls).toHaveLength(3); // 2 video segments + 1 concat
    expect(calls[0][0].arguments).not.toContain('lavfi');
    expect(calls[1][0].arguments).not.toContain('lavfi');
    expect(getWrittenConcatTxt()).toBe(
      "file '/data/data/com.longformai.app/cache/segment_0.mp4'\n" +
      "file '/data/data/com.longformai.app/cache/segment_1.mp4'\n"
    );
  });

  it('inserts a leading black filler segment when the first clip starts after 0s', async () => {
    const project = makeProjectWithNativePaths();
    project.timeline = [makeTimelineItem('item_1', 2, 4, 0)];

    const result = await requestVideoRender(project);
    expect(result.duration).toBe(6);

    const calls = vi.mocked(NativeFFmpeg.execute).mock.calls;
    expect(calls).toHaveLength(3); // leading gap + clip + concat
    expect(calls[0][0].arguments).toContain('color=c=black:s=1920x1080:r=30:d=2');
    expect(calls[1][0].arguments).toContain('/data/data/com.longformai.app/files/media_abc.mp4');
    expect(calls[1][0].arguments[calls[1][0].arguments.indexOf('-filter_complex') + 1]).toContain('crop=1920:1080:0:0');
    expect(getWrittenConcatTxt()).toBe(
      "file '/data/data/com.longformai.app/cache/segment_0.mp4'\n" +
      "file '/data/data/com.longformai.app/cache/segment_1.mp4'\n"
    );
  });

  it('inserts a black filler segment for a gap between two clips', async () => {
    const project = makeProjectWithNativePaths();
    project.timeline = [
      makeTimelineItem('item_1', 0, 2.5, 0),
      makeTimelineItem('item_2', 4, 3, 1),
    ];

    const result = await requestVideoRender(project);
    expect(result.duration).toBe(7);

    const calls = vi.mocked(NativeFFmpeg.execute).mock.calls;
    expect(calls).toHaveLength(4); // clip1 + gap + clip2 + concat
    expect(calls[0][0].arguments).toContain('/data/data/com.longformai.app/files/media_abc.mp4');
    expect(calls[1][0].arguments).toContain('color=c=black:s=1920x1080:r=30:d=1.5');
    expect(calls[2][0].arguments).toContain('/data/data/com.longformai.app/files/media_abc.mp4');
    expect(getWrittenConcatTxt()).toBe(
      "file '/data/data/com.longformai.app/cache/segment_0.mp4'\n" +
      "file '/data/data/com.longformai.app/cache/segment_1.mp4'\n" +
      "file '/data/data/com.longformai.app/cache/segment_2.mp4'\n"
    );
  });

  it('handles multiple gaps (leading, inter-clip, trailing from voiceover) and unsorted clips in chronological order', async () => {
    const project = makeProjectWithNativePaths();
    project.voiceover = {
      id: 'vo_1',
      nativePath: 'file:///data/data/com.longformai.app/files/vo.wav',
      duration: 12,
    } as unknown as LongFormProject['voiceover'];
    // Intentionally unsorted to verify chronological ordering parity with Python
    project.timeline = [
      makeTimelineItem('item_late', 6, 3, 0),
      makeTimelineItem('item_early', 1.5, 2.5, 0),
    ];

    const result = await requestVideoRender(project);
    expect(result.duration).toBe(12);

    const calls = vi.mocked(NativeFFmpeg.execute).mock.calls;
    // leading 1.5s + early 2.5s + mid 2s + late 3s + trailing 3s + concat = 6 calls
    expect(calls).toHaveLength(6);
    expect(calls[0][0].arguments).toContain('color=c=black:s=1920x1080:r=30:d=1.5');
    expect(calls[1][0].arguments).toContain('/data/data/com.longformai.app/files/media_abc.mp4');
    expect(calls[2][0].arguments).toContain('color=c=black:s=1920x1080:r=30:d=2');
    expect(calls[3][0].arguments).toContain('/data/data/com.longformai.app/files/media_abc.mp4');
    expect(calls[4][0].arguments).toContain('color=c=black:s=1920x1080:r=30:d=3');
    // Concat command carries full duration 12
    expect(calls[5][0].arguments).toContain('-t');
    expect(calls[5][0].arguments[calls[5][0].arguments.indexOf('-t') + 1]).toBe('12');
  });

  it('uses 1080x1920 resolution for vertical (9:16) gap filler segments', async () => {
    const project = makeProjectWithNativePaths();
    project.resolution = { width: 1080, height: 1920, aspectRatio: '9:16' };
    project.voiceover = {
      id: 'vo_1',
      nativePath: 'file:///data/data/com.longformai.app/files/vo.wav',
      duration: 9,
    } as unknown as LongFormProject['voiceover'];
    project.timeline = [makeTimelineItem('item_1', 1, 4, 0)];

    const result = await requestVideoRender(project);
    expect(result.width).toBe(1080);
    expect(result.height).toBe(1920);
    expect(result.aspectRatio).toBe('9:16');
    expect(result.duration).toBe(9);

    const calls = vi.mocked(NativeFFmpeg.execute).mock.calls;
    expect(calls).toHaveLength(4); // leading gap + clip + trailing gap + concat
    expect(calls[0][0].arguments).toContain('color=c=black:s=1080x1920:r=30:d=1');
    expect(calls[1][0].arguments[calls[1][0].arguments.indexOf('-filter_complex') + 1]).toContain('crop=1080:1920:1167:0');
    expect(calls[2][0].arguments).toContain('color=c=black:s=1080x1920:r=30:d=4');
  });

  it('does not double-count gaps when a clip has missing native media adjacent to a gap', async () => {
    const project = makeProjectWithoutNativePaths();
    project.timeline = [makeTimelineItem('item_missing', 2, 3, 0)];

    const result = await requestVideoRender(project);
    expect(result.duration).toBe(5);

    const calls = vi.mocked(NativeFFmpeg.execute).mock.calls;
    // 1 genuine leading gap (2s) + 1 missing-media black fallback (3s) + 1 concat = 3 calls
    expect(calls).toHaveLength(3);
    expect(calls[0][0].arguments).toContain('color=c=black:s=1920x1080:r=30:d=2');
    expect(calls[1][0].arguments).toContain('color=c=black:s=1920x1080:r=30:d=3');
  });

  it('ignores sub-threshold (<= 0.04s) micro-gaps and falls back to 5s on empty timelines', () => {
    const microGapPlan = planNativeRenderSegments({
      timeline: [
        makeTimelineItem('a', 0.02, 2, 0),
        makeTimelineItem('b', 2.05, 2, 0),
      ],
    });
    expect(microGapPlan.segments.every((s) => !s.isGap)).toBe(true);
    expect(microGapPlan.segments).toHaveLength(2);
    expect(microGapPlan.totalDuration).toBe(4.05);

    const emptyPlan = planNativeRenderSegments({ timeline: [] });
    expect(emptyPlan.totalDuration).toBe(5);
    expect(emptyPlan.segments).toEqual([{ isGap: true, startTime: 0, duration: 5 }]);
  });
});
