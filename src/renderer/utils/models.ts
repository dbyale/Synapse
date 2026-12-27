import path from 'path';
import fs from 'fs';
import https from 'https';
import { BrowserWindow } from 'electron';
import { ClientRequest, IncomingMessage } from 'http';
import { getModelsDirectory } from '../../main/settings';
import { mergeGgufSplits, cancelMerge } from '../../main/ggufSplit';
import type {
  ModelSearchResult,
  SearchFilter,
  LocalModel,
  DownloadProgress,
  RemoteModelFile,
} from '../preload.d';

// ── Raw shape returned by HuggingFace REST API ──
interface HFApiModel {
  _id: string;
  id: string;
  likes: number;
  trendingScore: number;
  private: boolean;
  downloads: number;
  tags: string[];
  pipeline_tag?: string;
  library_name?: string;
  createdAt: string;
  modelId: string;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const DEFAULT_FILTERS: SearchFilter[] = [
  { id: 'gguf', label: 'GGUF', type: 'library' },
];

interface ActiveDownloadRecord {
  req: ClientRequest;
  response?: IncomingMessage;
  destPath: string;
  filename: string;
  cancelled?: boolean;
  paused?: boolean;
  win: BrowserWindow | null;
  repoId: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

const activeDownloads = new Map<string, ActiveDownloadRecord>();

// When a download is prioritized, every other active model download is
// paused until the prioritized group finishes (or fails/cancels).
let prioritizedDownloads: Set<string> | null = null;

function emitDownloadStatus(
  record: ActiveDownloadRecord,
  status: DownloadProgress['status'],
) {
  record.win?.webContents.send('download-progress', {
    modelId: record.repoId,
    filename: record.filename,
    downloadedBytes: record.downloadedBytes,
    totalBytes: record.totalBytes,
    percent: record.percent,
    status,
  } as DownloadProgress);
}

function pauseDownloadRecord(record: ActiveDownloadRecord): boolean {
  if (record.paused || record.cancelled) return false;
  record.paused = true;
  record.response?.pause();
  emitDownloadStatus(record, 'paused');
  return true;
}

function resumeDownloadRecord(record: ActiveDownloadRecord): boolean {
  if (!record.paused || record.cancelled) return false;
  record.paused = false;
  record.response?.resume();
  emitDownloadStatus(record, 'downloading');
  return true;
}

/**
 * Resume every model download that was paused by the prioritize feature.
 * Non-model downloads live in a different map and are never touched.
 */
export function resumePausedModelDownloads(): string[] {
  const resumed: string[] = [];
  activeDownloads.forEach((record, key) => {
    if (resumeDownloadRecord(record)) resumed.push(key);
  });
  return resumed;
}

function maybeFinishPriority(): void {
  if (!prioritizedDownloads) return;
  const stillRunning = Array.from(prioritizedDownloads).some((key) => {
    const record = activeDownloads.get(key);
    return !!record && !record.cancelled;
  });
  if (stillRunning) return;
  prioritizedDownloads = null;
  resumePausedModelDownloads();
}

/**
 * Pause all model downloads except `keepKeys`, and resume any prioritized
 * downloads that were paused by a previous priority. Returns the paused keys.
 */
export function prioritizeModelDownloads(keepKeys: string[]): string[] {
  const keep = new Set(keepKeys);
  prioritizedDownloads = keep;
  const paused: string[] = [];

  activeDownloads.forEach((record, key) => {
    if (record.cancelled) return;
    if (keep.has(key)) {
      resumeDownloadRecord(record);
    } else if (pauseDownloadRecord(record)) {
      paused.push(key);
    }
  });

  // Covers the case where every prioritized target had already finished.
  maybeFinishPriority();
  return paused;
}

const SPLIT_PART_RE = /^(.*?)-(\d{4,5})-of-(\d{4,5})\.gguf$/i;

export function isSplitPart(filename: string): boolean {
  return SPLIT_PART_RE.test(path.basename(filename));
}

function resolveModelTargetDir(repoId: string, filename: string): string {
  const modelsDir = getModelsDirectory();
  const isProjector = filename.toLowerCase().includes('mmproj');
  const repoParts = repoId.split('/');
  let targetDir = path.join(modelsDir, ...repoParts);
  if (isProjector) {
    targetDir = path.join(targetDir, 'projectors');
  }
  return targetDir;
}

function resolveMergePaths(
  repoId: string,
  filename: string,
): {
  targetDir: string;
  base: string;
  mergedFilename: string;
  mergedPath: string;
} {
  const targetDir = resolveModelTargetDir(repoId, filename);
  const basename = path.basename(filename);
  const partMatch = basename.match(SPLIT_PART_RE);
  const base = partMatch ? partMatch[1] : basename.replace(/\.gguf$/i, '');
  const mergedFilename = `${base}.gguf`;
  return {
    targetDir,
    base,
    mergedFilename,
    mergedPath: path.join(targetDir, mergedFilename),
  };
}

// ── Helper to recursively scan folders for .gguf files ──
function walkDir(dir: string, callback: (filepath: string) => void) {
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir);

  files.forEach((file) => {
    const filepath = path.join(dir, file);
    const stat = fs.statSync(filepath);
    if (stat.isDirectory()) {
      walkDir(filepath, callback);
    } else {
      callback(filepath);
    }
  });
}

export async function searchModels(
  query: string,
  filters: SearchFilter[] = [],
  sort: string = 'trendingScore',
  direction: number = -1,
  limit: number = 20,
): Promise<ModelSearchResult[]> {
  const params = new URLSearchParams({
    limit: String(limit),
    sort,
    direction: String(direction),
  });

  // Only append search parameter if it's not empty
  if (query.trim()) {
    params.set('search', query.trim());
  }

  const tagFilters: string[] = [];

  // Default GGUF filter must be added manually if we default to []
  tagFilters.push('gguf');

  if (Array.isArray(filters)) {
    filters.forEach((filter) => {
      switch (filter.type) {
        case 'library':
        case 'tag':
        case 'language':
          if (filter.id !== 'gguf') tagFilters.push(filter.id);
          break;
        case 'pipeline_tag':
          params.set('pipeline_tag', filter.id);
          break;
        case 'author':
          params.set('author', filter.id);
          break;
      }
    });
  }

  if (tagFilters.length > 0) {
    params.set('filter', tagFilters.join(','));
  }

  const url = `https://huggingface.co/api/models?${params.toString()}`;

  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(
        `HuggingFace API returned ${response.status}: ${response.statusText}`,
      );
    }

    const models: HFApiModel[] = await response.json();

    return models.map((model) => {
      const repoId = model.id;
      const [author = 'unknown', ...nameParts] = repoId.split('/');
      const name = nameParts.join('/') || repoId;

      let parameters: string | null = null;
      const paramMatch = repoId.match(
        /((?:[A-Za-z])?\d+(?:\.\d+)?[bBmM](?:-[A-Za-z]\d+(?:\.\d+)?[bBmM])?|\d+x\d+(?:\.\d+)?[bBmM])/,
      );
      if (paramMatch) {
        parameters = paramMatch[0].toUpperCase();
      }

      return {
        id: repoId,
        author,
        name,
        downloads: model.downloads ?? 0,
        likes: model.likes ?? 0,
        trendingScore: model.trendingScore ?? 0,
        lastModified: model.createdAt ?? new Date().toISOString(),
        pipelineTag: model.pipeline_tag ?? 'unknown',
        parameters,
        tags: model.tags ?? [],
      };
    });
  } catch (err) {
    console.error('HuggingFace search error:', err);
    throw err;
  }
}

// ── List GGUF files and parse file sizes + quantizations ──
export async function listModelFiles(
  repoId: string,
): Promise<RemoteModelFile[]> {
  try {
    const response = await fetch(
      `https://huggingface.co/api/models/${repoId}/tree/main?recursive=true`,
    );
    if (!response.ok) return [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any[] = await response.json();
    const files: RemoteModelFile[] = [];

    data.forEach((file) => {
      if (file.type === 'file' && file.path.endsWith('.gguf')) {
        const filename = file.path;
        const lowerName = filename.toLowerCase();

        let quant = 'GGUF';
        let bits = 0;

        // Catch Vision Projectors (mmproj) and extract their specific bit format
        if (lowerName.includes('mmproj')) {
          const pMatch = filename.match(/mmproj-([^.]+)\.gguf/i);
          quant = pMatch ? pMatch[1].toUpperCase() : 'MMPROJ';
          bits = -1; // Flag as projector so they sort to the bottom
        } else {
          // Extract standard quantizations like Q4_K_M, IQ3_M, FP16, BF16, Q8_0
          const qMatch = filename.match(/(?:q|iq|fp|bf)\d+(?:_[a-z0-9_]+)?/i);
          if (qMatch) {
            quant = qMatch[0].toUpperCase();
            const bitMatch = quant.match(/\d+/);
            if (bitMatch) bits = parseInt(bitMatch[0], 10);
          } else {
            const fallback = filename.match(/(?:-|\.)([^.]+)\.gguf$/i);
            if (fallback) quant = fallback[1].toUpperCase();
          }
        }

        files.push({
          filename,
          sizeBytes: file.size,
          quantization: quant,
          bits,
        });
      }
    });

    return files;
  } catch (err) {
    console.error('Error listing model files:', err);
  }
  return [];
}

// ── External (keep-in-place) model registry ──
// Models registered with fileHandling 'keep' are never copied or moved: they
// live wherever the user put them. listLocalModels() cannot discover them by
// walking modelsDir, so their paths are recorded in a small JSON file inside
// it. Deleting one of these models removes only the record — the user's file
// is never touched.
interface ExternalModelEntry {
  filepath: string;
  author: string;
  modelName: string;
}

function externalRegistryPath(): string {
  return path.join(getModelsDirectory(), 'external-models.json');
}

function readExternalRegistry(): ExternalModelEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(externalRegistryPath(), 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeExternalRegistry(entries: ExternalModelEntry[]): void {
  const registryPath = externalRegistryPath();
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  fs.writeFileSync(registryPath, JSON.stringify(entries, null, 2));
}

// Windows paths are case-insensitive; compare registrations resolved.
function sameFilePath(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/** Remove a keep-in-place registration by path or filename. False if absent. */
function removeExternalRegistration(identifier: string): boolean {
  const entries = readExternalRegistry();
  const idx = entries.findIndex((e) =>
    path.isAbsolute(identifier)
      ? sameFilePath(e.filepath, identifier)
      : path.basename(e.filepath) === identifier,
  );
  if (idx === -1) return false;
  entries.splice(idx, 1);
  writeExternalRegistry(entries);
  return true;
}

/** Absolute path of a registered keep-in-place file by filename — lets old
 *  profiles that stored a models-dir-relative path for an external model
 *  still resolve at launch. */
export function findExternalRegistrationByFilename(
  filename: string,
): string | undefined {
  return readExternalRegistry().find(
    (e) => path.basename(e.filepath) === filename,
  )?.filepath;
}

/** Derive quantization + projector-ness from a .gguf filename. */
function describeGgufFilename(filename: string): {
  quantization: string;
  isProjector: boolean;
} {
  const lowerName = filename.toLowerCase();
  const isProjector = lowerName.includes('mmproj');
  let quant = 'Unknown';

  if (isProjector) {
    const pMatch = filename.match(/mmproj-([^.]+)\.gguf/i);
    quant = pMatch ? pMatch[1].toUpperCase() : 'MMPROJ';
  } else {
    const qMatch = filename.match(/(?:q|iq|fp|bf)\d+(?:_[a-z0-9_]+)?/i);
    if (qMatch) {
      quant = qMatch[0].toUpperCase();
    } else {
      const fallback = filename.match(/(?:-|\.)([^.]+)\.gguf$/i);
      if (fallback) quant = fallback[1].toUpperCase();
    }
  }

  return { quantization: quant, isProjector };
}

export async function registerLocalModel(
  payload: {
    name: string;
    author: string;
    modelPaths: string[];
    projectorPaths: string[];
    // 'keep' (default): reference the files where they are.
    // 'move': relocate them into the models directory (no copying on the
    // same volume; rename falls back to copy+delete only across drives).
    fileHandling?: 'keep' | 'move';
    // With 'move' + split GGUF parts: merge them into one file exactly as
    // the split-download flow does after downloading.
    mergeParts?: boolean;
  },
  win: BrowserWindow | null = null,
): Promise<{ success: boolean; message?: string }> {
  const fileHandling = payload.fileHandling ?? 'keep';

  for (const srcPath of [...payload.modelPaths, ...payload.projectorPaths]) {
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Model file not found: ${srcPath}`);
    }
  }

  // Create a folder structure: author/modelName
  const authorFolder = payload.author.replace(/[^a-zA-Z0-9_-]/g, '_');
  const modelFolderName = payload.name.replace(/[^a-zA-Z0-9_-]/g, '_');

  if (fileHandling === 'keep') {
    const entries = readExternalRegistry();
    for (const srcPath of [...payload.modelPaths, ...payload.projectorPaths]) {
      if (!entries.some((e) => sameFilePath(e.filepath, srcPath))) {
        entries.push({
          filepath: srcPath,
          author: authorFolder,
          modelName: modelFolderName,
        });
      }
    }
    writeExternalRegistry(entries);
    return { success: true };
  }

  const modelsDir = getModelsDirectory();
  const modelDir = path.join(modelsDir, authorFolder, modelFolderName);

  // Create the model directory if it doesn't exist
  if (!fs.existsSync(modelDir)) {
    try {
      fs.mkdirSync(modelDir, { recursive: true });
    } catch (err: any) {
      if (err.code !== 'EEXIST') {
        throw new Error(`Failed to create model directory: ${err.message}`);
      }
    }
  }

  // Move a file into `destDir`: same-volume rename (instant), falling back
  // to copy+delete when the source lives on another drive.
  const moveFile = async (srcPath: string, destDir: string) => {
    const filename = path.basename(srcPath);
    const destPath = path.join(destDir, filename);

    // Skip if already in the destination
    if (sameFilePath(srcPath, destPath)) return;

    if (fs.existsSync(destPath)) {
      throw new Error(
        `A file named ${filename} already exists in the model folder`,
      );
    }

    try {
      await fs.promises.rename(srcPath, destPath);
    } catch (err: any) {
      if (err.code !== 'EXDEV') {
        throw new Error(`Failed to move file ${filename}: ${err.message}`);
      }
      try {
        await fs.promises.copyFile(srcPath, destPath);
        await fs.promises.unlink(srcPath);
      } catch (moveErr: any) {
        throw new Error(
          `Failed to move file ${filename} across volumes: ${moveErr.message}`,
        );
      }
    }
  };

  // Move model files one by one: sequential keeps EXDEV fallbacks simple
  // and lets a mid-way failure leave an obvious part-moved state.
  for (const srcPath of payload.modelPaths) {
    // eslint-disable-next-line no-await-in-loop
    await moveFile(srcPath, modelDir);
  }

  // Move projector files into a 'projectors' subfolder
  if (payload.projectorPaths.length > 0) {
    const projectorDir = path.join(modelDir, 'projectors');

    if (!fs.existsSync(projectorDir)) {
      try {
        fs.mkdirSync(projectorDir, { recursive: true });
      } catch (err: any) {
        if (err.code !== 'EEXIST') {
          throw new Error(
            `Failed to create projector directory: ${err.message}`,
          );
        }
      }
    }

    for (const srcPath of payload.projectorPaths) {
      // eslint-disable-next-line no-await-in-loop
      await moveFile(srcPath, projectorDir);
    }
  }

  // Merge the moved parts with llama-gguf-split, identical to the
  // post-download merge (same progress events, same cancel channel).
  if (payload.mergeParts) {
    const partNames = payload.modelPaths
      .map((p) => path.basename(p))
      .filter((f) => SPLIT_PART_RE.test(f))
      .sort((a, b) => a.localeCompare(b));

    if (partNames.length > 1) {
      // Hoisted function declaration below; safe to call from here.
      // eslint-disable-next-line no-use-before-define
      await mergeSplitParts(
        `${authorFolder}/${modelFolderName}`,
        partNames[0],
        win,
      );
    }
  }

  return { success: true };
}

export function downloadModel(
  repoId: string,
  filename: string,
  win: BrowserWindow | null,
  resume: boolean = false,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const downloadKey = `${repoId}:${filename}`;
    const targetDir = resolveModelTargetDir(repoId, filename);

    const destPath = path.join(targetDir, path.basename(filename));
    const partPath = `${destPath}.part`;
    const destDir = path.dirname(destPath);

    if (!fs.existsSync(destDir)) {
      try {
        fs.mkdirSync(destDir, { recursive: true });
      } catch (err: any) {
        if (err.code !== 'EEXIST') {
          reject(err);
          return;
        }
      }
    }

    if (fs.existsSync(destPath)) {
      resolve(destPath);
      return;
    }

    let startByte = 0;
    if (resume) {
      if (fs.existsSync(partPath)) {
        startByte = fs.statSync(partPath).size;
      }
    } else if (fs.existsSync(partPath)) {
      try {
        fs.unlinkSync(partPath);
      } catch (e) {
        console.error('Failed to delete old part file:', e);
      }
    }

    const url = `https://huggingface.co/${repoId}/resolve/main/${filename}`;
    let file = fs.createWriteStream(partPath, {
      flags: startByte > 0 ? 'a' : 'w',
    });

    const doRequest = (downloadUrl: string, byteOffset: number) => {
      const cleanupAndReject = (err: Error) => {
        file.close();

        const record = activeDownloads.get(downloadKey);
        const wasCancelled = record?.cancelled;

        activeDownloads.delete(downloadKey);

        if (wasCancelled) {
          resolve('CANCELLED');
        } else {
          win?.webContents.send('download-progress', {
            modelId: repoId,
            filename,
            downloadedBytes: 0,
            totalBytes: 0,
            percent: 0,
            status: 'failed',
            error: err.message,
          } as DownloadProgress);

          reject(err);
        }

        maybeFinishPriority();
      };

      const options: https.RequestOptions = {};
      if (byteOffset > 0) {
        options.headers = { Range: `bytes=${byteOffset}-` };
      }

      const req = https.get(downloadUrl, options, (response) => {
        const record = activeDownloads.get(downloadKey);
        if (record) {
          record.response = response;
          if (record.paused) response.pause();
        }

        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location
        ) {
          response.resume();
          doRequest(response.headers.location, byteOffset);
          return;
        }

        if (response.statusCode === 200 && byteOffset > 0) {
          file.close();
          try {
            fs.unlinkSync(partPath);
          } catch (e) {}
          file = fs.createWriteStream(partPath);
          byteOffset = 0;
        }

        if (response.statusCode !== 200 && response.statusCode !== 206) {
          cleanupAndReject(
            new Error(`Download failed with status ${response.statusCode}`),
          );
          return;
        }

        const contentLength = parseInt(
          response.headers['content-length'] ?? '0',
          10,
        );
        const totalBytes =
          byteOffset > 0 ? contentLength + byteOffset : contentLength;
        let downloadedBytes = byteOffset;

        response.on('data', (chunk: Buffer) => {
          downloadedBytes += chunk.length;
          file.write(chunk);

          const percent =
            totalBytes > 0
              ? Math.round((downloadedBytes / totalBytes) * 100)
              : 0;
          const activeRecord = activeDownloads.get(downloadKey);
          if (activeRecord) {
            activeRecord.downloadedBytes = downloadedBytes;
            activeRecord.totalBytes = totalBytes;
            activeRecord.percent = percent;
          }

          const progress: DownloadProgress = {
            modelId: repoId,
            filename,
            downloadedBytes,
            totalBytes,
            percent,
          };

          win?.webContents.send('download-progress', progress);
        });

        response.on('end', () => {
          file.end(() => {
            try {
              fs.renameSync(partPath, destPath);
            } catch (e) {
              console.error('Failed to rename part file:', e);
            }
            activeDownloads.delete(downloadKey);
            win?.webContents.send('download-progress', {
              modelId: repoId,
              filename,
              downloadedBytes,
              totalBytes,
              percent: 100,
              status: 'completed',
            } as DownloadProgress);
            maybeFinishPriority();
            resolve(destPath);
          });
        });

        response.on('error', cleanupAndReject);
      });

      req.on('error', cleanupAndReject);

      activeDownloads.set(downloadKey, {
        req,
        destPath,
        filename,
        win,
        repoId,
        downloadedBytes: startByte,
        totalBytes: 0,
        percent: 0,
      });

      // A new model download that starts while another one is prioritized
      // should join the queue instead of competing for bandwidth.
      const newRecord = activeDownloads.get(downloadKey);
      if (
        newRecord &&
        prioritizedDownloads &&
        !prioritizedDownloads.has(downloadKey)
      ) {
        pauseDownloadRecord(newRecord);
      }
    };

    doRequest(url, startByte);
  });
}

export function mergeSplitParts(
  repoId: string,
  filename: string,
  win: BrowserWindow | null,
): Promise<string> {
  const { targetDir, base, mergedFilename, mergedPath } = resolveMergePaths(
    repoId,
    filename,
  );
  const fail = (message: string): never => {
    win?.webContents.send('download-progress', {
      modelId: repoId,
      filename: mergedFilename,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      status: 'failed',
      merge: true,
      error: message,
    } as DownloadProgress);
    throw new Error(message);
  };

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(targetDir);
  } catch {
    fail(`Model directory not found: ${targetDir}`);
  }
  const parts = entries
    .filter((f) => {
      const m = f.match(SPLIT_PART_RE);
      return !!m && m[1] === base;
    })
    .sort((a, b) => a.localeCompare(b));

  if (parts.length === 0) {
    if (fs.existsSync(mergedPath)) return Promise.resolve(mergedPath);
    fail(`No split parts found for ${base} in ${targetDir}`);
  }
  const totalMatch = parts[0].match(SPLIT_PART_RE);
  const expectedTotal = totalMatch ? parseInt(totalMatch[3], 10) : parts.length;
  if (parts.length !== expectedTotal || !/-00001-of-/i.test(parts[0])) {
    fail(
      `Incomplete split model ${base}: found ${parts.length} of ${expectedTotal} parts`,
    );
  }

  const partPaths = parts.map((p) => path.join(targetDir, p));
  let totalBytes = 0;
  try {
    totalBytes = partPaths.reduce((sum, p) => sum + fs.statSync(p).size, 0);
  } catch {
    fail(`Failed to read split part sizes for ${base}`);
  }

  try {
    const statfs = (
      fs as unknown as {
        statfsSync?: (p: string) => { bfree: number; bsize: number };
      }
    ).statfsSync;
    if (typeof statfs === 'function') {
      const { bfree, bsize } = statfs(targetDir);
      const freeBytes = bfree * bsize;
      if (freeBytes < totalBytes * 1.05) {
        fail(
          `Insufficient disk space to merge ${base}: need ~${(totalBytes / 1024 / 1024 / 1024).toFixed(1)} GB free`,
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Insufficient'))
      throw err;
  }

  win?.webContents.send('download-progress', {
    modelId: repoId,
    filename: mergedFilename,
    downloadedBytes: totalBytes,
    totalBytes,
    percent: 100,
    status: 'merging',
    merge: true,
  } as DownloadProgress);

  const firstPartPath = partPaths[0];
  return mergeGgufSplits(firstPartPath, mergedPath).then(
    () => {
      try {
        const mergedSize = fs.statSync(mergedPath).size;
        const maxPart = Math.max(...partPaths.map((p) => fs.statSync(p).size));
        if (mergedSize < maxPart || mergedSize < totalBytes * 0.9) {
          fail(`Merged file verification failed for ${mergedFilename}`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Merged file'))
          throw err;
        fail(`Merged file not found: ${mergedFilename}`);
      }
      for (const p of partPaths) {
        try {
          fs.unlinkSync(p);
        } catch (e) {
          console.error('Failed to delete split part:', p, e);
        }
      }
      win?.webContents.send('download-progress', {
        modelId: repoId,
        filename: mergedFilename,
        downloadedBytes: totalBytes,
        totalBytes,
        percent: 100,
        status: 'completed',
        merge: true,
      } as DownloadProgress);
      return mergedPath;
    },
    (err: Error): string => {
      return fail(err.message || `Failed to merge ${base}`);
    },
  );
}

export async function downloadSplitModel(
  repoId: string,
  filenames: string[],
  win: BrowserWindow | null,
  resume: boolean = false,
): Promise<string> {
  if (filenames.length === 0) throw new Error('No files to download');
  if (filenames.length === 1 || !filenames.some((f) => isSplitPart(f))) {
    return downloadModel(repoId, filenames[0], win, resume);
  }
  const results = await Promise.all(
    filenames.map((f) => downloadModel(repoId, f, win, resume)),
  );
  if (results.includes('CANCELLED')) return 'CANCELLED';
  return mergeSplitParts(repoId, filenames[0], win);
}

export function cancelSplitMerge(repoId: string, filename: string): boolean {
  const { mergedPath } = resolveMergePaths(repoId, filename);
  return cancelMerge(mergedPath);
}

export function deletePartFile(repoId: string, filename: string): boolean {
  const targetDir = resolveModelTargetDir(repoId, filename);
  const partPath = path.join(targetDir, `${path.basename(filename)}.part`);
  if (fs.existsSync(partPath)) {
    try {
      fs.unlinkSync(partPath);
      return true;
    } catch (err) {
      console.error('Failed to delete part file:', err);
      return false;
    }
  }
  return false;
}

export function cleanupPartFiles(): void {
  const modelsDir = getModelsDirectory();
  if (!fs.existsSync(modelsDir)) return;
  function walkAndClean(dir: string): void {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        walkAndClean(fullPath);
      } else if (fullPath.endsWith('.part')) {
        try {
          fs.unlinkSync(fullPath);
          console.log(`[cleanup] Deleted part file: ${fullPath}`);
        } catch (err) {
          console.error(
            `[cleanup] Failed to delete part file: ${fullPath}`,
            err,
          );
        }
      }
    }
  }
  walkAndClean(modelsDir);
}

export function cancelDownload(repoId: string, filename: string): boolean {
  const record = activeDownloads.get(`${repoId}:${filename}`);
  if (record) {
    record.cancelled = true;

    record.win?.webContents.send('download-progress', {
      modelId: record.repoId,
      filename,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      status: 'cancelled',
    } as DownloadProgress);

    record.req.destroy();
    // If the cancelled download was the prioritized one, let the paused
    // downloads continue immediately.
    maybeFinishPriority();
    return true;
  }
  return false;
}

export function listLocalModels(): LocalModel[] {
  const modelsDir = getModelsDirectory();
  if (!fs.existsSync(modelsDir)) return [];

  // Temporarily defined as any[] to inject the extended fields required by the frontend
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const models: any[] = [];

  // Use recursive search instead of flat readdirSync
  walkDir(modelsDir, (filepath) => {
    if (filepath.endsWith('.gguf')) {
      const stats = fs.statSync(filepath);
      const filename = path.basename(filepath);

      // Calculate author and model names based on parent folder structure
      const relativePath = path.relative(modelsDir, filepath);
      const pathParts = relativePath.split(path.sep);

      let author = 'Local';
      let modelName = 'Uncategorized';

      if (pathParts.length >= 3) {
        // e.g., author/modelName/filename.gguf or author/modelName/projectors/filename.gguf
        author = pathParts[0];
        modelName = pathParts[1];
      } else if (pathParts.length === 2) {
        // Just directly dropped into a folder (fallback)
        author = pathParts[0];
        modelName = pathParts[0];
      }

      // Recreate the repo ID equivalent for UI grouping
      const generalName =
        pathParts.length >= 3 ? `${author}/${modelName}` : modelName;

      // Extract details from the filename
      const { quantization: quant, isProjector } =
        describeGgufFilename(filename);

      models.push({
        filename,
        filepath,
        sizeBytes: stats.size,
        lastModified: stats.mtime.toISOString(),
        // Metadata required for ExtendedLocalModel by the LocalModelGroupCard
        generalName,
        quantization: quant,
        isProjector,
      });
    }
  });

  // Models registered with 'keep' live in the user's own folders: pull them
  // from the registry so they list like any other local model, but flagged
  // so the UI can tag them and delete can leave the originals alone.
  for (const entry of readExternalRegistry()) {
    try {
      const stats = fs.statSync(entry.filepath);
      const filename = path.basename(entry.filepath);
      const { quantization: quant, isProjector } =
        describeGgufFilename(filename);

      models.push({
        filename,
        filepath: entry.filepath,
        sizeBytes: stats.size,
        lastModified: stats.mtime.toISOString(),
        generalName: `${entry.author}/${entry.modelName}`,
        quantization: quant,
        isProjector,
        isExternalDir: true,
      });
    } catch {
      // The user moved or deleted the original file; skip it for now. The
      // registration stays so putting the file back restores the model.
    }
  }

  return models as LocalModel[];
}

export function deleteLocalModel(identifier: string): boolean {
  const modelsDir = getModelsDirectory();

  // Keep-in-place models live in the user's own folders: "deleting" one
  // drops the registration only, never the file itself.
  if (removeExternalRegistration(identifier)) return true;

  let foundPath: string | null = null;

  if (path.isAbsolute(identifier) && fs.existsSync(identifier)) {
    foundPath = identifier;
  } else {
    walkDir(modelsDir, (filepath) => {
      if (path.basename(filepath) === identifier) {
        foundPath = filepath;
      }
    });
  }

  if (foundPath) {
    // Delete the file
    fs.unlinkSync(foundPath);

    // Clean up empty parent directories
    let currentDir = path.dirname(foundPath);
    const normalizedModelsDir = path.normalize(modelsDir);

    // Keep going up the directory tree while we're inside modelsDir
    while (
      currentDir.startsWith(normalizedModelsDir) &&
      currentDir !== normalizedModelsDir
    ) {
      try {
        const contents = fs.readdirSync(currentDir);

        // If directory is empty, delete it and move up
        if (contents.length === 0) {
          fs.rmdirSync(currentDir);
          console.log(`Deleted empty directory: ${currentDir}`);
          currentDir = path.dirname(currentDir);
        } else {
          // Directory has files, stop cleanup
          break;
        }
      } catch (err) {
        console.error(`Error cleaning up directory ${currentDir}:`, err);
        break;
      }
    }

    return true;
  }

  return false;
}
