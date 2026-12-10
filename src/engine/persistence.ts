import { LongFormProject, MediaAsset, ProjectMode, ProjectResolution, VoiceoverTrack } from '../types/project';
import {
  getProjectModeFromResolution,
  HORIZONTAL_RESOLUTION,
  normalizeFrameConfig,
  validateSupportedResolution,
} from './schema';
import { resolveNativeMediaUrl } from '../platform/androidMedia';

const DB_NAME = 'longformai_db';
const DB_VERSION = 1;
const PROJECT_STORE = 'projects';
const MEDIA_BLOBS_STORE = 'media_blobs';

export const CURRENT_PROJECT_KEY = 'current_project';
export const VERTICAL_PROJECT_KEY = 'current_vertical_project';
const VERTICAL_BLOB_PREFIX = 'vertical::';

// In-memory fallback for environments without native IndexedDB (e.g. Node tests)
export interface StoredProjectRecord {
  id: string;
  project: LongFormProject;
  revision: number;
  savedAt: number;
}

export interface StoredBlobRecord {
  id: string;
  name: string;
  type: string;
  mimeType: string;
  blob: Blob;
  updatedAt: number;
  ownerMode?: ProjectMode;
}

const inMemoryProjectStore = new Map<string, StoredProjectRecord>();
const inMemoryBlobStore = new Map<string, StoredBlobRecord>();

/**
 * Returns the canonical IndexedDB project record key for the specified editing mode.
 */
export function getProjectStorageKey(mode: ProjectMode = 'horizontal'): string {
  return mode === 'vertical' ? VERTICAL_PROJECT_KEY : CURRENT_PROJECT_KEY;
}

/**
 * Returns the storage key for a persisted media blob in the given editing mode.
 * Horizontal preserves bare IDs for backward compatibility with existing storage.
 */
export function getScopedBlobKey(id: string, mode: ProjectMode = 'horizontal'): string {
  return mode === 'vertical' ? `${VERTICAL_BLOB_PREFIX}${id}` : id;
}

/**
 * Collects all asset and voiceover IDs referenced by a project.
 */
export function collectProjectAssetIds(
  project?: Pick<LongFormProject, 'media' | 'voiceover'> | null
): Set<string> {
  const ids = new Set<string>();
  if (!project) return ids;
  for (const m of project.media || []) {
    if (m?.id) ids.add(m.id);
  }
  if (project.voiceover?.id) {
    ids.add(project.voiceover.id);
  }
  return ids;
}

/**
 * Collects all native Android file paths referenced by a project.
 */
export function collectProjectNativePaths(
  project?: Pick<LongFormProject, 'media' | 'voiceover'> | null
): Set<string> {
  const paths = new Set<string>();
  if (!project) return paths;
  for (const m of project.media || []) {
    if (m?.nativePath) paths.add(m.nativePath);
  }
  if (project.voiceover?.nativePath) {
    paths.add(project.voiceover.nativePath);
  }
  return paths;
}

/**
 * Checks if IndexedDB is supported in the current environment
 */
export function isIndexedDBAvailable(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch {
    return false;
  }
}

/**
 * Opens and initializes the IndexedDB database
 */
export function openDB(): Promise<IDBDatabase | null> {
  if (!isIndexedDBAvailable()) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(PROJECT_STORE)) {
          db.createObjectStore(PROJECT_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(MEDIA_BLOBS_STORE)) {
          db.createObjectStore(MEDIA_BLOBS_STORE, { keyPath: 'id' });
        }
      };

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onerror = () => {
        console.warn('IndexedDB open error:', request.error);
        resolve(null);
      };
    } catch (e) {
      console.warn('IndexedDB open exception:', e);
      resolve(null);
    }
  });
}

async function idbPut<T>(storeName: string, record: T, onFallback: () => void): Promise<void> {
  const db = await openDB();
  if (!db) {
    onFallback();
    return;
  }

  return new Promise((resolve, reject) => {
    try {
      const transaction = db.transaction([storeName], 'readwrite');
      const store = transaction.objectStore(storeName);
      const request = store.put(record);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    } catch {
      onFallback();
      resolve();
    }
  });
}

async function idbGet<T>(
  storeName: string,
  key: string,
  onFallback: () => T | null
): Promise<T | null> {
  const db = await openDB();
  if (!db) {
    return onFallback();
  }

  return new Promise((resolve) => {
    try {
      const transaction = db.transaction([storeName], 'readonly');
      const store = transaction.objectStore(storeName);
      const request = store.get(key);
      request.onsuccess = () => {
        if (request.result) {
          resolve(request.result as T);
        } else {
          resolve(onFallback());
        }
      };
      request.onerror = () => resolve(onFallback());
    } catch {
      resolve(onFallback());
    }
  });
}

async function idbDelete(
  storeName: string,
  key: string,
  onFallbackDelete: () => void
): Promise<void> {
  onFallbackDelete();
  const db = await openDB();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const transaction = db.transaction([storeName], 'readwrite');
      const store = transaction.objectStore(storeName);
      const request = store.delete(key);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbGetAll<T>(storeName: string, onFallback: () => T[]): Promise<T[]> {
  const db = await openDB();
  if (!db) {
    return onFallback();
  }

  return new Promise((resolve) => {
    try {
      const transaction = db.transaction([storeName], 'readonly');
      const store = transaction.objectStore(storeName);
      const request = store.getAll();
      request.onsuccess = () => {
        resolve(Array.isArray(request.result) ? (request.result as T[]) : onFallback());
      };
      request.onerror = () => resolve(onFallback());
    } catch {
      resolve(onFallback());
    }
  });
}

function normalizeProjectResolutionForStorage(
  rawResolution: unknown
): ProjectResolution | null {
  if (rawResolution === undefined || rawResolution === null) {
    return { ...HORIZONTAL_RESOLUTION };
  }
  const check = validateSupportedResolution(rawResolution);
  return check.resolution;
}

/**
 * Strips non-serializable properties (e.g. in-memory File instances and temporary blob: URLs)
 * while preserving all project metadata, transcripts, timings, framing, and annotations.
 */
export function sanitizeProjectForStorage(project: LongFormProject): LongFormProject {
  const resolution: ProjectResolution =
    normalizeProjectResolutionForStorage(project.resolution) || { ...HORIZONTAL_RESOLUTION };

  return {
    ...project,
    resolution,
    frame: normalizeFrameConfig(project.frame, resolution),
    media: project.media.map((m) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { file, url, ...rest } = m;
      return {
        ...rest,
        url: '', // Object URL will be regenerated from persisted blob upon hydration
      };
    }),
    voiceover: project.voiceover
      ? (() => {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { file, url, ...restVo } = project.voiceover;
          return {
            ...restVo,
            url: '',
          };
        })()
      : undefined,
  };
}

/**
 * Persists project state locally to IndexedDB under its mode-specific key.
 * Preserves 'current_project' for 16:9 horizontal and uses 'current_vertical_project' for 9:16 vertical.
 */
export async function saveProjectLocal(
  project: LongFormProject,
  revision: number = Date.now(),
  expectedMode?: ProjectMode
): Promise<void> {
  const detectedMode = getProjectModeFromResolution(project.resolution);
  if (expectedMode && detectedMode !== expectedMode) {
    throw new Error(
      `Refusing to save ${detectedMode} project under ${expectedMode} storage key.`
    );
  }

  const targetMode = expectedMode ?? detectedMode;
  const storageKey = getProjectStorageKey(targetMode);
  const sanitized = sanitizeProjectForStorage(project);
  const record: StoredProjectRecord = {
    id: storageKey,
    project: sanitized,
    revision,
    savedAt: Date.now(),
  };

  await idbPut(PROJECT_STORE, record, () => {
    inMemoryProjectStore.set(storageKey, record);
  });
}

/**
 * Loads the saved project for the requested mode from local IndexedDB.
 * Legacy projects missing `resolution` default to horizontal (1920x1080) and are never loaded into vertical mode.
 */
export async function loadProjectLocal(
  mode: ProjectMode = 'horizontal'
): Promise<StoredProjectRecord | null> {
  const storageKey = getProjectStorageKey(mode);
  const rawRecord = await idbGet<StoredProjectRecord>(
    PROJECT_STORE,
    storageKey,
    () => inMemoryProjectStore.get(storageKey) || null
  );

  if (!rawRecord || !rawRecord.project) {
    return null;
  }

  const resolvedResolution = normalizeProjectResolutionForStorage(rawRecord.project.resolution);
  if (!resolvedResolution) {
    return null;
  }

  if (getProjectModeFromResolution(resolvedResolution) !== mode) {
    return null;
  }

  const normalizedProject: LongFormProject = {
    ...rawRecord.project,
    resolution: resolvedResolution,
    frame: normalizeFrameConfig(rawRecord.project.frame, resolvedResolution),
  };

  return {
    ...rawRecord,
    project: normalizedProject,
  };
}

async function getOtherProjectsReferencedAssets(excludeStorageKey: string): Promise<{
  assetIds: Set<string>;
  nativePaths: Set<string>;
}> {
  const records = await idbGetAll<StoredProjectRecord>(PROJECT_STORE, () =>
    Array.from(inMemoryProjectStore.values())
  );

  const assetIds = new Set<string>();
  const nativePaths = new Set<string>();

  for (const record of records) {
    if (!record || record.id === excludeStorageKey || !record.project) continue;
    for (const id of collectProjectAssetIds(record.project)) {
      assetIds.add(id);
    }
    for (const nativePath of collectProjectNativePaths(record.project)) {
      nativePaths.add(nativePath);
    }
  }

  return { assetIds, nativePaths };
}

/**
 * Checks whether a native file path is still referenced by another persisted project.
 */
export async function isNativePathReferencedByOtherMode(
  nativePath: string,
  mode: ProjectMode
): Promise<boolean> {
  if (!nativePath) return false;
  const { nativePaths } = await getOtherProjectsReferencedAssets(getProjectStorageKey(mode));
  return nativePaths.has(nativePath);
}

/**
 * Persists a media binary blob / file to IndexedDB.
 * When `mode` is 'vertical', uses an isolated vertical keyspace; 'horizontal' preserves bare IDs for compatibility.
 */
export async function saveMediaBlob(
  id: string,
  fileOrBlob: File | Blob,
  name: string,
  type: string,
  mode?: ProjectMode
): Promise<void> {
  const storageKey = mode ? getScopedBlobKey(id, mode) : id;
  const mimeType =
    fileOrBlob.type || (type === 'video' ? 'video/mp4' : type === 'audio' ? 'audio/wav' : 'image/jpeg');
  const record: StoredBlobRecord = {
    id: storageKey,
    name,
    type,
    mimeType,
    blob: fileOrBlob,
    updatedAt: Date.now(),
    ...(mode ? { ownerMode: mode } : {}),
  };

  await idbPut(MEDIA_BLOBS_STORE, record, () => {
    inMemoryBlobStore.set(storageKey, record);
  });
}

async function getRawBlobRecord(storageKey: string): Promise<StoredBlobRecord | null> {
  return idbGet<StoredBlobRecord>(
    MEDIA_BLOBS_STORE,
    storageKey,
    () => inMemoryBlobStore.get(storageKey) || null
  );
}

/**
 * Retrieves a media binary blob from IndexedDB with mode isolation.
 */
export async function getMediaBlob(
  id: string,
  mode?: ProjectMode
): Promise<StoredBlobRecord | null> {
  if (mode === 'vertical') {
    const verticalRecord = await getRawBlobRecord(getScopedBlobKey(id, 'vertical'));
    if (verticalRecord) {
      return verticalRecord;
    }
    // Fallback for un-scoped 4-arg saves only when not owned by horizontal
    const bareRecord = await getRawBlobRecord(id);
    if (bareRecord && bareRecord.ownerMode !== 'horizontal') {
      return bareRecord;
    }
    return null;
  }

  const record = await getRawBlobRecord(id);
  if (record && record.ownerMode !== 'vertical') {
    return record;
  }
  return null;
}

async function deleteRawBlobRecord(storageKey: string): Promise<void> {
  await idbDelete(MEDIA_BLOBS_STORE, storageKey, () => {
    inMemoryBlobStore.delete(storageKey);
  });
}

/**
 * Deletes a media blob from IndexedDB safely.
 * When `mode` is supplied, only removes blobs owned by that mode and never deletes shared blobs still referenced by another project.
 */
export async function deleteMediaBlob(id: string, mode?: ProjectMode): Promise<void> {
  if (!mode) {
    await deleteRawBlobRecord(id);
    return;
  }

  const targetStorageKey = getProjectStorageKey(mode);
  const otherMode: ProjectMode = mode === 'vertical' ? 'horizontal' : 'vertical';

  if (mode === 'vertical') {
    await deleteRawBlobRecord(getScopedBlobKey(id, 'vertical'));
  }

  const otherRefs = await getOtherProjectsReferencedAssets(targetStorageKey);
  if (otherRefs.assetIds.has(id)) {
    return;
  }

  const bareRecord = await getRawBlobRecord(id);
  if (bareRecord && bareRecord.ownerMode !== otherMode) {
    await deleteRawBlobRecord(id);
  }
}

/**
 * Deletes multiple media blobs from IndexedDB safely for the given mode.
 */
export async function deleteMediaBlobs(ids: string[], mode?: ProjectMode): Promise<void> {
  for (const id of ids) {
    await deleteMediaBlob(id, mode);
  }
}

/**
 * Clears ONLY the specified mode's persisted project and its exclusively owned media blobs.
 * Preserves the other mode's project and any media blobs referenced by it.
 */
export async function clearProjectLocal(
  mode: ProjectMode,
  extraCandidateAssetIds: string[] = []
): Promise<void> {
  const targetStorageKey = getProjectStorageKey(mode);
  const otherMode: ProjectMode = mode === 'vertical' ? 'horizontal' : 'vertical';

  const targetRecord = await idbGet<StoredProjectRecord>(
    PROJECT_STORE,
    targetStorageKey,
    () => inMemoryProjectStore.get(targetStorageKey) || null
  );

  await idbDelete(PROJECT_STORE, targetStorageKey, () => {
    inMemoryProjectStore.delete(targetStorageKey);
  });

  const candidateIds = new Set<string>(collectProjectAssetIds(targetRecord?.project));
  for (const id of extraCandidateAssetIds) {
    if (id) candidateIds.add(id);
  }

  if (candidateIds.size === 0) {
    return;
  }

  const otherRefs = await getOtherProjectsReferencedAssets(targetStorageKey);

  for (const assetId of candidateIds) {
    if (mode === 'vertical') {
      await deleteRawBlobRecord(getScopedBlobKey(assetId, 'vertical'));
    }

    if (!otherRefs.assetIds.has(assetId)) {
      const bareRecord = await getRawBlobRecord(assetId);
      if (bareRecord && bareRecord.ownerMode !== otherMode) {
        await deleteRawBlobRecord(assetId);
      }
    }
  }
}

/**
 * Clears ALL saved projects and media blobs globally from IndexedDB (explicit global reset / test teardown).
 */
export async function clearLocalProject(): Promise<void> {
  inMemoryProjectStore.clear();
  inMemoryBlobStore.clear();

  const db = await openDB();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const transaction = db.transaction([PROJECT_STORE, MEDIA_BLOBS_STORE], 'readwrite');
      transaction.objectStore(PROJECT_STORE).clear();
      transaction.objectStore(MEDIA_BLOBS_STORE).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Re-hydrates a loaded project with fresh object URLs and File instances
 * from the stored IndexedDB media blobs in that project's mode namespace.
 */
export async function hydrateProjectWithBlobs(storedProject: LongFormProject): Promise<LongFormProject> {
  const resolution =
    normalizeProjectResolutionForStorage(storedProject.resolution) || { ...HORIZONTAL_RESOLUTION };
  const mode = getProjectModeFromResolution(resolution);

  const hydratedMedia: MediaAsset[] = await Promise.all(
    storedProject.media.map(async (m) => {
      if (m.nativePath) {
        return {
          ...m,
          url: resolveNativeMediaUrl(m.nativePath),
        };
      }

      const blobRecord = await getMediaBlob(m.id, mode);
      if (blobRecord && blobRecord.blob) {
        const file = new File([blobRecord.blob], m.name, {
          type: blobRecord.mimeType || blobRecord.blob.type,
          lastModified: m.createdAt || Date.now(),
        });
        const url = URL.createObjectURL(file);
        return {
          ...m,
          file,
          url,
        };
      }
      return {
        ...m,
        url: '',
      };
    })
  );

  let hydratedVoiceover: VoiceoverTrack | undefined = storedProject.voiceover;
  if (storedProject.voiceover) {
    if (storedProject.voiceover.nativePath) {
      hydratedVoiceover = {
        ...storedProject.voiceover,
        url: resolveNativeMediaUrl(storedProject.voiceover.nativePath),
      };
    } else {
      const voBlobRecord = await getMediaBlob(storedProject.voiceover.id, mode);
      if (voBlobRecord && voBlobRecord.blob) {
        const file = new File([voBlobRecord.blob], storedProject.voiceover.name, {
          type: voBlobRecord.mimeType || voBlobRecord.blob.type,
          lastModified: storedProject.voiceover.createdAt || Date.now(),
        });
        const url = URL.createObjectURL(file);
        hydratedVoiceover = {
          ...storedProject.voiceover,
          file,
          url,
        };
      } else {
        hydratedVoiceover = {
          ...storedProject.voiceover,
          url: '',
        };
      }
    }
  }

  return {
    ...storedProject,
    resolution,
    frame: normalizeFrameConfig(storedProject.frame, resolution),
    media: hydratedMedia,
    voiceover: hydratedVoiceover,
  };
}
