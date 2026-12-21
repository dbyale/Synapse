// npm install minimatch
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { minimatch } from 'minimatch';

/**
 * Filesystem tool configuration. There is deliberately no module-level state:
 * every operation receives the settings resolved for the calling profile, so
 * two profiles can use different directories and read limits at the same time.
 * The shape is declared by the filesystem extension's own manifest `settings`
 * block; this interface is just its typed view.
 */
export interface FileSystemSettings {
  allowedDirectories: string[];
  /** Empty → resolved to the app's drive root by the extension's defaults. */
  hostDirectory: string;
  maxReadSize: number;
}

export function sanitizePath(raw: string): string {
  const sanitized = raw.replace(/[}{"';`]/g, '').trim();
  if (sanitized === '') {
    throw new Error('Invalid path: empty after sanitization');
  }
  return sanitized;
}

export function normalizePath(
  inputPath: string,
  settings: FileSystemSettings,
): string {
  const hostDirectory = path.resolve(settings.hostDirectory || process.cwd());
  const placeholderMap: Record<string, string> = {
    root: os.homedir(),
    '~': os.homedir(),
    '.': hostDirectory,
    home: os.homedir(),
    cwd: hostDirectory,
    desktop: path.join(os.homedir(), 'Desktop'),
    documents: path.join(os.homedir(), 'Documents'),
    downloads: path.join(os.homedir(), 'Downloads'),
  };

  const lowerInput = inputPath.toLowerCase();
  if (placeholderMap[lowerInput]) {
    return placeholderMap[lowerInput];
  }

  if (inputPath.startsWith('~')) {
    return path.join(os.homedir(), inputPath.slice(1));
  }

  if (!path.isAbsolute(inputPath)) {
    return path.resolve(hostDirectory, inputPath);
  }

  return inputPath;
}

export function validatePath(
  filePath: string,
  settings: FileSystemSettings,
): void {
  const allowed = settings.allowedDirectories ?? [];
  if (allowed.length === 0) return;
  const resolvedPath = path.resolve(filePath);
  for (const allowedDir of allowed) {
    if (resolvedPath.startsWith(path.resolve(allowedDir))) return;
  }
  throw new Error(`Path '${filePath}' is not within allowed directories`);
}

/**
 * Resolve a source entry (from a filesystem tool, or a file:// URL) into a
 * real filesystem path, using the very same rules the filesystem tools use:
 * the same sanitizing, the same host directory for relative paths, the same
 * allowed-directories boundary. Returns null for anything that cannot be a
 * local file — empty values, malformed file URLs, paths outside the allowed
 * directories, or paths that do not exist on disk — so the shell never
 * receives web-sourced strings as paths.
 */
export function resolveOpenablePath(
  raw: unknown,
  settings: FileSystemSettings,
): string | null {
  if (typeof raw !== 'string') return null;
  let target = raw.trim();
  if (target === '') return null;
  if (/^file:/i.test(target)) {
    try {
      target = fileURLToPath(target);
    } catch {
      return null;
    }
  }
  try {
    const resolved = normalizePath(sanitizePath(target), settings);
    validatePath(resolved, settings);
    return existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function overReadSizeWarning(maxReadSize: number): string {
  return `Warning: Operation over ${maxReadSize} characters and may overload context. If reading this file is necessary, use offsets and limits to read smaller sections`;
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.csv': 'text/csv',
  };
  return mimeMap[ext] || 'application/octet-stream';
}

function generateDiff(oldText: string, newText: string): string {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const diffs: string[] = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    const oldLine = oldLines[i];
    const newLine = newLines[j];
    if (i < oldLines.length && j < newLines.length && oldLine === newLine) {
      i++;
      j++;
      continue;
    }
    if (
      j + 1 < newLines.length &&
      i < oldLines.length &&
      oldLine === newLines[j + 1]
    ) {
      if (newLine) diffs.push(`+ ${newLine}`);
      j++;
      continue;
    }
    if (
      i + 1 < oldLines.length &&
      j < newLines.length &&
      oldLines[i + 1] === newLine
    ) {
      if (oldLine) diffs.push(`- ${oldLine}`);
      i++;
      continue;
    }
    if (i < oldLines.length && oldLine) diffs.push(`- ${oldLine}`);
    if (j < newLines.length && newLine) diffs.push(`+ ${newLine}`);
    if (i < oldLines.length) i++;
    if (j < newLines.length) j++;
  }
  return diffs.length > 0 ? diffs.join('\n') : '(no changes)';
}

async function walkDirectory(
  dir: string,
  pattern: string,
  excludePatterns: string[],
): Promise<string[]> {
  const results: string[] = [];
  async function walk(currentPath: string): Promise<void> {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      const relativePath = path.relative(dir, fullPath);
      const isExcluded = excludePatterns.some((p) =>
        minimatch(relativePath, p),
      );
      if (isExcluded) continue;
      if (entry.isDirectory()) await walk(fullPath);
      else if (minimatch(entry.name, pattern)) results.push(fullPath);
    }
  }
  await walk(dir);
  return results;
}

interface TreeNode {
  name: string;
  type: 'file' | 'directory';
  size?: number;
  children?: TreeNode[];
}

async function buildDirectoryTree(
  dir: string,
  excludePatterns: string[],
): Promise<TreeNode[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const nodes: TreeNode[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(dir, fullPath);
    const isExcluded = excludePatterns.some((p) => minimatch(relativePath, p));
    if (isExcluded) continue;
    if (entry.isDirectory()) {
      nodes.push({
        name: entry.name,
        type: 'directory',
        children: await buildDirectoryTree(fullPath, excludePatterns),
      });
    } else {
      const stat = await fs.stat(fullPath);
      nodes.push({ name: entry.name, type: 'file', size: stat.size });
    }
  }
  return nodes;
}

function formatPermissions(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, '0');
}

export async function readTextFile(
  params: { path: string; head?: number; tail?: number },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    if (!existsSync(p)) throw new Error(`File not found: ${p}`);
    const content = await fs.readFile(p, 'utf-8');
    let lines = content.split('\n');
    if (params.head !== undefined && params.head > 0)
      lines = lines.slice(0, params.head);
    if (params.tail !== undefined && params.tail > 0)
      lines = lines.slice(-params.tail);
    const result = lines.join('\n');
    if (result.length > settings.maxReadSize) {
      return overReadSizeWarning(settings.maxReadSize);
    }
    return result;
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function readMediaFile(
  params: { path: string },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    if (!existsSync(p)) throw new Error(`File not found: ${p}`);
    const data = await fs.readFile(p);
    const result = { mimeType: getMimeType(p), data: data.toString('base64') };
    const json = JSON.stringify(result);
    if (json.length > settings.maxReadSize) {
      return overReadSizeWarning(settings.maxReadSize);
    }
    return json;
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function readMediaFileAsDataUrl(
  params: { path: string },
  settings: FileSystemSettings,
): Promise<{ dataUrl: string; mimeType: string }> {
  const p = normalizePath(sanitizePath(params.path), settings);
  validatePath(p, settings);
  if (!existsSync(p)) throw new Error(`File not found: ${p}`);
  const mimeType = getMimeType(p);
  const buf = await fs.readFile(p);
  return {
    dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
    mimeType,
  };
}

export async function readMultipleFiles(
  params: { paths: string[] },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const results: Array<{ path: string; content?: string; error?: string }> =
      [];
    for (const filePath of params.paths) {
      try {
        const p = normalizePath(sanitizePath(filePath), settings);
        validatePath(p, settings);
        const content = await fs.readFile(p, 'utf-8');
        if (content.length > settings.maxReadSize) {
          results.push({
            path: p,
            content: overReadSizeWarning(settings.maxReadSize),
          });
        } else {
          results.push({ path: p, content });
        }
      } catch (error) {
        results.push({
          path: filePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return JSON.stringify(results);
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function writeFile(
  params: { path: string; content: string },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    const dirPath = path.dirname(p);
    if (!existsSync(dirPath)) await fs.mkdir(dirPath, { recursive: true });
    await fs.writeFile(p, params.content, 'utf-8');
    return `File written successfully: ${p}`;
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function editFile(
  params: {
    path: string;
    edits: Array<{ oldText?: string; newText: string }>;
    dryRun?: boolean;
  },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    const hasAppend = params.edits.some(
      (e: any) => e.oldText == null || e.oldText === '',
    );
    let content: string;
    let originalContent: string;
    if (existsSync(p)) {
      content = await fs.readFile(p, 'utf-8');
      originalContent = content;
    } else {
      if (hasAppend) {
        originalContent = '';
        content = '';
      } else {
        throw new Error(`File not found: ${p}`);
      }
    }
    for (let i = 0; i < params.edits.length; i++) {
      const edit = params.edits[i] as any;
      if (typeof edit?.newText !== 'string') {
        throw new Error(`Edit ${i}: newText must be a string`);
      }
      if (
        edit.oldText != null &&
        edit.oldText !== '' &&
        typeof edit.oldText !== 'string'
      ) {
        throw new Error(`Edit ${i}: oldText must be a string if provided`);
      }
      const oldText = edit.oldText;
      const isAppend = oldText == null || oldText === '';
      if (isAppend) {
        content += edit.newText;
        continue;
      }
      if (!content.includes(oldText))
        throw new Error(`Old text not found in file: ${oldText}`);
      content = content.replace(oldText, edit.newText);
    }
    const diff = generateDiff(originalContent, content);
    if (!params.dryRun) {
      const dirPath = path.dirname(p);
      if (!existsSync(dirPath)) await fs.mkdir(dirPath, { recursive: true });
      await fs.writeFile(p, content, 'utf-8');
    }
    const isAppendOperation = hasAppend;
    const result = {
      dryRun: params.dryRun ?? false,
      diff,
      message: params.dryRun
        ? isAppendOperation
          ? 'DRY RUN: File would be apended'
          : 'DRY RUN: Changes not applied'
        : isAppendOperation
          ? 'File apended successfully'
          : 'File edited successfully',
    };
    return JSON.stringify(result);
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function createDirectory(
  params: { path: string },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    await fs.mkdir(p, { recursive: true });
    return `Directory created successfully: ${p}`;
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function listDirectory(
  params: { path: string },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    if (!existsSync(p)) throw new Error(`Directory not found: ${p}`);
    const entries = await fs.readdir(p, { withFileTypes: true });
    const lines = entries.map(
      (e) => `${e.isDirectory() ? '[DIR]' : '[FILE]'} ${e.name}`,
    );
    return lines.join('\n') || '(empty directory)';
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function listDirectoryWithSizes(
  params: { path: string; sortBy?: string },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    if (!existsSync(p)) throw new Error(`Directory not found: ${p}`);
    const entries = await fs.readdir(p, { withFileTypes: true });
    const items = await Promise.all(
      entries.map(async (e) => {
        const stat = await fs.stat(path.join(p, e.name));
        return {
          name: e.name,
          type: e.isDirectory() ? 'DIR' : 'FILE',
          size: stat.size,
        };
      }),
    );
    if (params.sortBy === 'size') items.sort((a, b) => b.size - a.size);
    else if (params.sortBy === 'name')
      items.sort((a, b) => a.name.localeCompare(b.name));
    return (
      items
        .map(
          (i) =>
            `${i.type.padEnd(4)} ${i.size.toString().padStart(10)} ${i.name}`,
        )
        .join('\n') || '(empty directory)'
    );
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function moveFile(
  params: { source: string; destination: string },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const source = normalizePath(sanitizePath(params.source), settings);
    const destination = normalizePath(
      sanitizePath(params.destination),
      settings,
    );
    validatePath(source, settings);
    validatePath(destination, settings);
    if (!existsSync(source))
      throw new Error(`Source file not found: ${source}`);
    const destDir = path.dirname(destination);
    if (!existsSync(destDir)) await fs.mkdir(destDir, { recursive: true });
    await fs.rename(source, destination);
    return `File moved successfully from ${source} to ${destination}`;
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function searchFiles(
  params: { path: string; pattern: string; excludePatterns?: string[] },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    if (!existsSync(p)) throw new Error(`Directory not found: ${p}`);
    const files = await walkDirectory(
      p,
      params.pattern,
      params.excludePatterns ?? [],
    );
    return files.length > 0
      ? files.join('\n')
      : `No files matching pattern "${params.pattern}" found`;
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function directoryTree(
  params: { path: string; excludePatterns?: string[] },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    if (!existsSync(p)) throw new Error(`Directory not found: ${p}`);
    const tree = await buildDirectoryTree(p, params.excludePatterns ?? []);
    function formatTree(nodes: TreeNode[], prefix = ''): string {
      return nodes
        .map((node, i) => {
          const isLast = i === nodes.length - 1;
          const line = `${prefix}${isLast ? '└── ' : '├── '}${node.name}${node.type === 'directory' ? '/' : ''}${node.size !== undefined ? ` (${node.size} bytes)` : ''}`;
          const childLines = node.children?.length
            ? formatTree(node.children, prefix + (isLast ? '    ' : '│   '))
            : '';
          return childLines ? `${line}\n${childLines}` : line;
        })
        .join('\n');
    }
    return formatTree(tree) || '(empty directory)';
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function getFileInfo(
  params: { path: string },
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const p = normalizePath(sanitizePath(params.path), settings);
    validatePath(p, settings);
    if (!existsSync(p)) throw new Error(`Path not found: ${p}`);
    const stat = await fs.stat(p);
    const result = {
      path: path.resolve(p),
      isFile: stat.isFile(),
      isDirectory: stat.isDirectory(),
      size: stat.size,
      permissions: formatPermissions(stat.mode),
      created: stat.birthtime.toISOString(),
      modified: stat.mtime.toISOString(),
      accessed: stat.atime.toISOString(),
    };
    return JSON.stringify(result);
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function listAllowedDirectories(
  settings: FileSystemSettings,
): Promise<string> {
  try {
    const dirs = settings.allowedDirectories ?? [];
    return dirs.length > 0
      ? dirs.map((d) => path.resolve(d)).join('\n')
      : 'All directories allowed (no restrictions configured)';
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}
