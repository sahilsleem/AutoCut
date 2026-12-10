import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  CURRENT_PROJECT_KEY,
  VERTICAL_PROJECT_KEY,
  getProjectStorageKey,
  getScopedBlobKey,
  saveProjectLocal,
  loadProjectLocal,
  saveMediaBlob,
  getMediaBlob,
  deleteMediaBlob,
  clearProjectLocal,
  clearLocalProject,
  hydrateProjectWithBlobs,
  isNativePathReferencedByOtherMode,
} from './persistence';
import {
  createInitialProjectForMode,
  exportProjectToPortableJSON,
  validateAndParseProjectJSON,
  HORIZONTAL_RESOLUTION,
  VERTICAL_RESOLUTION,
} from './schema';
import {
  persistProjectForMode,
  loadHydratedProjectForMode,
  resetPersistedProjectForMode,
  normalizeImportedProjectForMode,
} from '../state/useProjectStore';
import { LongFormProject } from '../types/project';

vi.mock('../platform/androidMedia', () => ({
  resolveNativeMediaUrl: vi.fn((p: string) => `http://localhost/_capacitor_file_${p.replace(/^file:\/\//, '')}`),
  removeNativeMedia: vi.fn().mockResolvedValue(undefined),
}));

import { removeNativeMedia } from '../platform/androidMedia';

/**
 * Lightweight IndexedDB mock implementing object stores, put, get, delete, getAll, and clear
 * so both real IDB code paths and store-key isolation are tested deterministically.
 */
function createMockIndexedDB() {
  const stores = new Map<string, Map<string, unknown>>();

  const makeRequest = <T,>(executor: () => T) => {
    const req: any = {
      result: undefined as unknown as T,
      error: null,
      onsuccess: null as ((ev?: any) => void) | null,
      onerror: null as ((ev?: any) => void) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  const makeObjectStore = (name: string) => {
    if (!stores.has(name)) {
      stores.set(name, new Map());
    }
    const map = stores.get(name)!;
    return {
      put: (record: any) =>
        makeRequest(() => {
          map.set(record.id, structuredCloneSafe(record));
          return record.id;
        }),
      get: (key: string) =>
        makeRequest(() => {
          const val = map.get(key);
          return val !== undefined ? structuredCloneSafe(val) : undefined;
        }),
      delete: (key: string) =>
        makeRequest(() => {
          map.delete(key);
          return undefined;
        }),
      getAll: () =>
        makeRequest(() => Array.from(map.values()).map((v) => structuredCloneSafe(v))),
      clear: () =>
        makeRequest(() => {
          map.clear();
          return undefined;
        }),
    };
  };

  const db = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return makeObjectStore(name);
    },
    transaction: (storeNames: string[]) => {
      const tx: any = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore: (name: string) => {
          if (!storeNames.includes(name)) {
            throw new Error(`Store ${name} not in transaction`);
          }
          return makeObjectStore(name);
        },
      };
      // Trigger tx.oncomplete after pending microtask store requests
      queueMicrotask(() => {
        queueMicrotask(() => {
          tx.oncomplete?.();
        });
      });
      return tx;
    },
  };

  const factory: any = {
    open: () => {
      const req: any = {
        result: db,
        error: null,
        onupgradeneeded: null as ((ev?: any) => void) | null,
        onsuccess: null as ((ev?: any) => void) | null,
        onerror: null as ((ev?: any) => void) | null,
      };
      queueMicrotask(() => {
        if (!stores.has('projects') || !stores.has('media_blobs')) {
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  return { factory, stores };
}

function structuredCloneSafe<T>(val: T): T {
  if (val === null || typeof val !== 'object') return val;
  if (val instanceof Blob) return val;
  if (Array.isArray(val)) return val.map((item) => structuredCloneSafe(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = structuredCloneSafe(v);
  }
  return out as T;
}

function makeMediaEntry(id: string, name: string, isVertical = false) {
  return {
    id,
    name,
    type: 'video' as const,
    url: '',
    width: isVertical ? 1080 : 1920,
    height: isVertical ? 1920 : 1080,
    duration: 8,
    aspectRatio: isVertical ? 9 / 16 : 16 / 9,
    aspectRatioLabel: isVertical ? '9:16 Vertical' : '16:9 Native',
    createdAt: Date.now(),
  };
}

describe('Phase 3: Horizontal & Vertical Persistence Isolation', () => {
  let originalIndexedDB: unknown;
  let mockIdb: ReturnType<typeof createMockIndexedDB>;

  beforeEach(async () => {
    originalIndexedDB = (globalThis as any).indexedDB;
    mockIdb = createMockIndexedDB();
    (globalThis as any).indexedDB = mockIdb.factory;
    vi.clearAllMocks();
    await clearLocalProject();
  });

  afterEach(() => {
    (globalThis as any).indexedDB = originalIndexedDB;
  });

  it('1. creates horizontal (1920x1080) and vertical (1080x1920) projects independently', () => {
    expect(CURRENT_PROJECT_KEY).toBe('current_project');
    expect(VERTICAL_PROJECT_KEY).toBe('current_vertical_project');
    expect(getProjectStorageKey('horizontal')).toBe('current_project');
    expect(getProjectStorageKey('vertical')).toBe('current_vertical_project');

    const horizontal = createInitialProjectForMode('horizontal', 'Docu Film');
    const vertical = createInitialProjectForMode('vertical', 'Vertical Reel');

    expect(horizontal.id).not.toBe(vertical.id);
    expect(horizontal.resolution).toEqual(HORIZONTAL_RESOLUTION);
    expect(horizontal.frame?.enabled).toBe(false);

    expect(vertical.resolution).toEqual(VERTICAL_RESOLUTION);
    expect(vertical.frame).toEqual({ enabled: false });
  });

  it('2-4. saves and reloads both projects independently without overwriting each other', async () => {
    const horizontal = createInitialProjectForMode('horizontal', 'Horizontal Story');
    horizontal.media.push(makeMediaEntry('h_media_1', 'landscape.mp4', false));

    const vertical = createInitialProjectForMode('vertical', 'Vertical Story');
    vertical.media.push(makeMediaEntry('v_media_1', 'portrait.mp4', true));

    await saveProjectLocal(horizontal);
    await saveProjectLocal(vertical);

    // Save vertical again with updated name — horizontal must remain intact
    vertical.name = 'Vertical Story v2';
    await saveProjectLocal(vertical);

    const loadedH = await loadProjectLocal('horizontal');
    const loadedV = await loadProjectLocal('vertical');

    expect(loadedH?.id).toBe('current_project');
    expect(loadedH?.project.name).toBe('Horizontal Story');
    expect(loadedH?.project.resolution).toEqual({ width: 1920, height: 1080, aspectRatio: '16:9' });
    expect(loadedH?.project.media.map((m) => m.id)).toEqual(['h_media_1']);

    expect(loadedV?.id).toBe('current_vertical_project');
    expect(loadedV?.project.name).toBe('Vertical Story v2');
    expect(loadedV?.project.resolution).toEqual({ width: 1080, height: 1920, aspectRatio: '9:16' });
    expect(loadedV?.project.media.map((m) => m.id)).toEqual(['v_media_1']);

    // Save horizontal again with updated name — vertical must remain intact
    horizontal.name = 'Horizontal Story v2';
    await saveProjectLocal(horizontal);

    const reloadedV = await loadProjectLocal('vertical');
    expect(reloadedV?.project.name).toBe('Vertical Story v2');
    expect(reloadedV?.project.media.map((m) => m.id)).toEqual(['v_media_1']);
  });

  it('5. resetting vertical project preserves horizontal project and its blobs', async () => {
    const horizontal = createInitialProjectForMode('horizontal', 'Keep Me Horizontal');
    horizontal.media.push(makeMediaEntry('media_h_keep', 'h_keep.mp4', false));
    await saveMediaBlob('media_h_keep', new Blob(['h-bytes'], { type: 'video/mp4' }), 'h_keep.mp4', 'video', 'horizontal');
    await persistProjectForMode(horizontal, 'horizontal');

    const vertical = createInitialProjectForMode('vertical', 'Delete Me Vertical');
    vertical.media.push(makeMediaEntry('media_v_del', 'v_del.mp4', true));
    await saveMediaBlob('media_v_del', new Blob(['v-bytes'], { type: 'video/mp4' }), 'v_del.mp4', 'video', 'vertical');
    await persistProjectForMode(vertical, 'vertical');

    const freshVertical = await resetPersistedProjectForMode('vertical', vertical);

    expect(freshVertical.id).not.toBe(vertical.id);
    expect(freshVertical.resolution).toEqual(VERTICAL_RESOLUTION);
    expect(await loadProjectLocal('vertical')).toBeNull();
    expect(await getMediaBlob('media_v_del', 'vertical')).toBeNull();

    const survivedH = await loadHydratedProjectForMode('horizontal');
    expect(survivedH.project?.name).toBe('Keep Me Horizontal');
    expect(survivedH.project?.resolution).toEqual(HORIZONTAL_RESOLUTION);
    expect(survivedH.project?.media[0].file?.name).toBe('h_keep.mp4');
    expect(await getMediaBlob('media_h_keep', 'horizontal')).not.toBeNull();
  });

  it('6. resetting horizontal project preserves vertical project and its blobs', async () => {
    const horizontal = createInitialProjectForMode('horizontal', 'Reset Horizontal');
    horizontal.media.push(makeMediaEntry('media_h_del', 'h_del.mp4', false));
    await saveMediaBlob('media_h_del', new Blob(['h-bytes']), 'h_del.mp4', 'video', 'horizontal');
    await persistProjectForMode(horizontal, 'horizontal');

    const vertical = createInitialProjectForMode('vertical', 'Keep Vertical');
    vertical.media.push(makeMediaEntry('media_v_keep', 'v_keep.mp4', true));
    await saveMediaBlob('media_v_keep', new Blob(['v-bytes']), 'v_keep.mp4', 'video', 'vertical');
    await persistProjectForMode(vertical, 'vertical');

    const freshHorizontal = await resetPersistedProjectForMode('horizontal', horizontal);

    expect(freshHorizontal.id).not.toBe(horizontal.id);
    expect(freshHorizontal.resolution).toEqual(HORIZONTAL_RESOLUTION);
    expect(await loadProjectLocal('horizontal')).toBeNull();
    expect(await getMediaBlob('media_h_del', 'horizontal')).toBeNull();

    const survivedV = await loadHydratedProjectForMode('vertical');
    expect(survivedV.project?.name).toBe('Keep Vertical');
    expect(survivedV.project?.resolution).toEqual(VERTICAL_RESOLUTION);
    expect(survivedV.project?.media[0].file?.name).toBe('v_keep.mp4');
    expect(await getMediaBlob('media_v_keep', 'vertical')).not.toBeNull();
  });

  it('7a. isolates colliding media IDs across modes and preserves mode-specific blobs on delete', async () => {
    expect(getScopedBlobKey('clip_same', 'horizontal')).toBe('clip_same');
    expect(getScopedBlobKey('clip_same', 'vertical')).toBe('vertical::clip_same');

    const hProj = createInitialProjectForMode('horizontal', 'H Collide');
    hProj.media.push(makeMediaEntry('clip_same', 'horizontal_cut.mp4', false));

    const vProj = createInitialProjectForMode('vertical', 'V Collide');
    vProj.media.push(makeMediaEntry('clip_same', 'vertical_cut.mp4', true));

    await saveMediaBlob('clip_same', new Blob(['horizontal-data']), 'horizontal_cut.mp4', 'video', 'horizontal');
    await saveMediaBlob('clip_same', new Blob(['vertical-data']), 'vertical_cut.mp4', 'video', 'vertical');
    await saveProjectLocal(hProj);
    await saveProjectLocal(vProj);

    // Delete in vertical mode must only remove vertical::clip_same
    await deleteMediaBlob('clip_same', 'vertical');

    expect(await getMediaBlob('clip_same', 'vertical')).toBeNull();
    const hBlob = await getMediaBlob('clip_same', 'horizontal');
    expect(hBlob?.name).toBe('horizontal_cut.mp4');

    const hydratedH = await hydrateProjectWithBlobs(hProj);
    expect(hydratedH.media[0].file?.name).toBe('horizontal_cut.mp4');
  });

  it('7b. protects un-scoped shared media blobs and shared nativePath files still referenced by the other project', async () => {
    const sharedNativePath = 'file:///data/user/0/com.longformai.app/files/shared_clip.mp4';
    const verticalOnlyNativePath = 'file:///data/user/0/com.longformai.app/files/vertical_only.mp4';

    // Un-scoped 4-arg blob referenced by BOTH projects
    await saveMediaBlob('shared_bare_id', new Blob(['shared']), 'shared.mp4', 'video');

    const hProj = createInitialProjectForMode('horizontal', 'H Shared');
    hProj.media.push({ ...makeMediaEntry('shared_bare_id', 'shared.mp4', false), nativePath: sharedNativePath });
    await saveProjectLocal(hProj);

    const vProj = createInitialProjectForMode('vertical', 'V Shared');
    vProj.media.push(
      { ...makeMediaEntry('shared_bare_id', 'shared.mp4', true), nativePath: sharedNativePath },
      { ...makeMediaEntry('v_only_id', 'v_only.mp4', true), nativePath: verticalOnlyNativePath }
    );
    await saveProjectLocal(vProj);

    // Resetting vertical must keep 'shared_bare_id' and must not remove sharedNativePath on Android
    expect(await isNativePathReferencedByOtherMode(sharedNativePath, 'vertical')).toBe(true);
    expect(await isNativePathReferencedByOtherMode(verticalOnlyNativePath, 'vertical')).toBe(false);

    await resetPersistedProjectForMode('vertical', vProj);

    expect(await getMediaBlob('shared_bare_id', 'horizontal')).not.toBeNull();
    expect(removeNativeMedia).toHaveBeenCalledWith(verticalOnlyNativePath);
    expect(removeNativeMedia).not.toHaveBeenCalledWith(sharedNativePath);
  });

  it('8. loads legacy horizontal project missing resolution and rejects it in vertical mode', async () => {
    const legacyRecord = {
      id: CURRENT_PROJECT_KEY,
      revision: 1,
      savedAt: 1700000000000,
      project: {
        version: '1.0',
        id: 'legacy_no_resolution',
        name: 'Legacy Horizontal',
        fps: 30,
        media: [],
        timeline: [],
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
      },
    };
    mockIdb.stores.get('projects')?.set(CURRENT_PROJECT_KEY, legacyRecord);

    const loadedH = await loadProjectLocal('horizontal');
    expect(loadedH).not.toBeNull();
    expect(loadedH?.project.name).toBe('Legacy Horizontal');
    expect(loadedH?.project.resolution).toEqual({ width: 1920, height: 1080, aspectRatio: '16:9' });
    expect(loadedH?.project.frame?.enabled).toBe(true);

    // Must not accidentally load into vertical mode even if checked
    expect(await loadProjectLocal('vertical')).toBeNull();
  });

  it('9. preserves resolution across JSON export/import and refuses silent cross-mode conversion', async () => {
    const vertical = createInitialProjectForMode('vertical', 'Portable Vertical');
    const json = exportProjectToPortableJSON(vertical);
    const parsed = validateAndParseProjectJSON(json);

    expect(parsed.isValid).toBe(true);
    expect(parsed.project?.resolution).toEqual(VERTICAL_RESOLUTION);

    const validImport = normalizeImportedProjectForMode(parsed.project!, 'vertical');
    expect(validImport.ok).toBe(true);
    if (validImport.ok) {
      expect(validImport.project.resolution).toEqual(VERTICAL_RESOLUTION);
      expect(validImport.project.frame?.enabled).toBe(false);
    }

    // Importing vertical JSON into horizontal mode must be rejected rather than silently converted
    const wrongModeImport = normalizeImportedProjectForMode(parsed.project!, 'horizontal');
    expect(wrongModeImport.ok).toBe(false);

    // Saving vertical project under horizontal storage key must throw
    await expect(saveProjectLocal(vertical, undefined, 'horizontal')).rejects.toThrow(/Refusing to save/);
  });

  it('10. repeated switching between horizontal and vertical modes never mixes projects', async () => {
    const h = createInitialProjectForMode('horizontal', 'Horizon A');
    const v = createInitialProjectForMode('vertical', 'Vertical B');

    for (let i = 0; i < 4; i++) {
      h.name = `Horizon_${i}`;
      await persistProjectForMode(h, 'horizontal');

      const loadedVBefore = await loadHydratedProjectForMode('vertical');
      if (i > 0) {
        expect(loadedVBefore.project?.name).toBe(`Vertical_${i - 1}`);
        expect(loadedVBefore.project?.resolution).toEqual(VERTICAL_RESOLUTION);
      }

      v.name = `Vertical_${i}`;
      await persistProjectForMode(v, 'vertical');

      const loadedH = await loadHydratedProjectForMode('horizontal');
      expect(loadedH.project?.name).toBe(`Horizon_${i}`);
      expect(loadedH.project?.resolution).toEqual(HORIZONTAL_RESOLUTION);
    }
  });

  it('11. reset cleans up unsaved in-memory asset blobs for that mode only without reusing stale project data', async () => {
    const h = createInitialProjectForMode('horizontal', 'H Active');
    h.media.push(makeMediaEntry('h_unsaved_or_saved', 'h.mp4', false));
    await saveMediaBlob('h_unsaved_or_saved', new Blob(['h']), 'h.mp4', 'video', 'horizontal');
    await saveProjectLocal(h);

    // Vertical project had an in-memory media asset whose project JSON wasn't saved yet
    const unsavedV = createInitialProjectForMode('vertical', 'Unsaved V');
    unsavedV.media.push(makeMediaEntry('v_unsaved_asset', 'v.mp4', true));
    await saveMediaBlob('v_unsaved_asset', new Blob(['v']), 'v.mp4', 'video', 'vertical');

    const freshAfterReset = await resetPersistedProjectForMode('vertical', unsavedV);

    expect(freshAfterReset.id).not.toBe(unsavedV.id);
    expect(freshAfterReset.media).toEqual([]);
    expect(freshAfterReset.timeline).toEqual([]);
    expect(freshAfterReset.resolution).toEqual(VERTICAL_RESOLUTION);

    expect(await getMediaBlob('v_unsaved_asset', 'vertical')).toBeNull();
    // Horizontal remains untouched
    expect((await loadProjectLocal('horizontal'))?.project.name).toBe('H Active');
    expect(await getMediaBlob('h_unsaved_or_saved', 'horizontal')).not.toBeNull();
  });

  it('works identically under the in-memory fallback when IndexedDB is unavailable', async () => {
    (globalThis as any).indexedDB = undefined;
    await clearLocalProject();

    const h = createInitialProjectForMode('horizontal', 'Mem H');
    const v = createInitialProjectForMode('vertical', 'Mem V');
    await saveMediaBlob('mem_h', new Blob(['mh']), 'mh.mp4', 'video', 'horizontal');
    await saveMediaBlob('mem_v', new Blob(['mv']), 'mv.mp4', 'video', 'vertical');
    h.media.push(makeMediaEntry('mem_h', 'mh.mp4', false));
    v.media.push(makeMediaEntry('mem_v', 'mv.mp4', true));

    await saveProjectLocal(h);
    await saveProjectLocal(v);

    await clearProjectLocal('vertical');

    expect(await loadProjectLocal('vertical')).toBeNull();
    expect(await getMediaBlob('mem_v', 'vertical')).toBeNull();
    expect((await loadProjectLocal('horizontal'))?.project.name).toBe('Mem H');
    expect(await getMediaBlob('mem_h', 'horizontal')).not.toBeNull();
  });

  it('rejects malformed or cross-mode tampered project records during loadProjectLocal', async () => {
    const vertical = createInitialProjectForMode('vertical', 'Misplaced Vertical');
    mockIdb.stores.get('projects')?.set(CURRENT_PROJECT_KEY, {
      id: CURRENT_PROJECT_KEY,
      revision: 1,
      savedAt: Date.now(),
      project: vertical as LongFormProject,
    });

    // Horizontal mode must not accidentally load a 9:16 project
    expect(await loadProjectLocal('horizontal')).toBeNull();
  });
});
