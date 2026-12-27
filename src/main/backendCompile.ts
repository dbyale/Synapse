// The from-source llama.cpp build (Developer ▸ Compile llama.cpp). A pipeline,
// not a wizard: each stage is one visible step of one run — download the
// pinned source archive, configure with cmake, build ONLY the three binaries
// Synapse launches, then install them through the same stage→verify→swap path
// as a downloaded backend, down to the synapse-backend.json marker. Once the
// swap lands, the folder is an ordinary Synapse backend: picker, update state,
// fit-probe pairing and all.
//
// The toolchain (cmake, compiler) is probed and installed separately by
// main/toolchain.ts; this module assumes it is there and resolves cmake with
// resolveCmakeBinary when the build starts.
import { BrowserWindow } from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import * as tar from 'tar';
import { loadSettings, saveSettings } from './settings';
import { getBackendDir } from './backendPaths';
import { backendsChanged, commitStagedBackend } from './binaryDownloads';
import {
  downloadFileTo,
  findCudaToolkit,
  findVulkanRoot,
  getMsvcEnvironment,
  ninjaUsable,
  resolveCmakeBinary,
  resolveNinjaBinary,
} from './toolchain';
import {
  getLlamaVersion,
  getSynapseVersion,
  readBackendMarker,
  writeBackendMarker,
} from './backendVersions';
import {
  COMPILE_TARGETS,
  CUDA_RUNTIME_DLL_PREFIXES,
  cmakeBuildArgs,
  cmakeConfigureArgs,
  compiledBackendLabel,
  compiledFolderName,
  nextCompiledFolder,
  sourceArchiveUrl,
  type CompileOptions,
  type ToolkitPaths,
  type ToolchainPlatform,
} from '../shared/toolchain';
import type {
  CompileLogEvent,
  CompileOptions as RendererCompileOptions,
  CompileState,
} from '../renderer/preload.d';

const MAX_LOG_LINES = 1200;
const MAX_LINE_CHARS = 400;

interface CompileRun {
  options: CompileOptions;
  /** Toolkit locations resolved once at start, shared by preview + configure. */
  toolkits: ToolkitPaths;
  stage: CompileState['stage'];
  startedAt: number;
  child: ChildProcess | null;
  cancelled: boolean;
  error?: string;
  /** Folder the finished build was installed into (unique per compile). */
  installedFolder?: string;
  /** Ring of recent output lines, replayed for a renderer that opens late. */
  log: CompileLogEvent[];
}

let current: CompileRun | null = null;

function log(...args: unknown[]) {
  console.log('[backend:compile]', ...args);
}

function broadcastState(run: CompileRun): void {
  const state: CompileState = {
    stage: run.stage,
    ref: run.options.ref,
    startedAt: run.startedAt,
    error: run.error,
    vulkan: run.options.vulkan,
    cuda: run.options.cuda,
    folder: run.installedFolder,
  };
  BrowserWindow.getAllWindows().forEach((win) => {
    if (!win.isDestroyed()) win.webContents.send('compile:state', state);
  });
}

function pushLog(
  run: CompileRun,
  win: BrowserWindow | null,
  line: string,
  stream: 'out' | 'err',
): void {
  const trimmed = line.replace(/\r$/, '').slice(0, MAX_LINE_CHARS);
  if (!trimmed.trim()) return;
  const event: CompileLogEvent = { line: trimmed, stream };
  run.log.push(event);
  if (run.log.length > MAX_LOG_LINES)
    run.log.splice(0, run.log.length - MAX_LOG_LINES);
  if (win && !win.isDestroyed()) win.webContents.send('compile:log', event);
}

function setStage(
  run: CompileRun,
  win: BrowserWindow | null,
  stage: CompileState['stage'],
  message?: string,
  error?: string,
): void {
  run.stage = stage;
  run.error = error;
  if (message && win && !win.isDestroyed()) {
    pushLog(run, win, message, 'out');
  }
  broadcastState(run);
}

/** Latest (or last finished) compile run, for a modal that opens mid-build. */
export function getCompileState(): CompileState | null {
  if (!current) return null;
  return {
    stage: current.stage,
    ref: current.options.ref,
    startedAt: current.startedAt,
    error: current.error,
    vulkan: current.options.vulkan,
    cuda: current.options.cuda,
    folder: current.installedFolder,
    log: current.log.slice(-400),
  };
}

export function cancelCompile(): boolean {
  if (!current || current.cancelled) return false;
  current.cancelled = true;
  const { child } = current;
  if (child && child.pid) {
    // cmake/msbuild spawn whole process trees; killing only the direct child
    // leaves compilers running and keeps files locked on Windows.
    if (process.platform === 'win32') {
      spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
      });
    } else {
      child.kill('SIGKILL');
    }
  }
  return true;
}

// The done screen (and the backend settings list) can rename an installed
// binary by its folder. The label lives twice — the settings record and the
// folder's marker — and the marker wins every read (backendInventory reads
// it first), so both have to move or the rename silently reverts.
// (Exported for the rename test.)
export function renameBackendLabel(folder: string, name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  // Only compiled installs are renamable here, and only by a folder name
  // this feature could have produced — never an arbitrary path.
  if (!/^source-[A-Za-z0-9._-]+(-\d+)?$/.test(folder)) return false;
  const settings = loadSettings();
  const record = (settings.backendDownloads ?? []).find(
    (entry) => entry.folder === folder,
  );
  if (record) {
    record.label = trimmed;
    saveSettings(settings);
  }
  const installDir = path.join(getBackendDir(settings), folder);
  const marker = readBackendMarker(installDir);
  if (marker) {
    marker.label = trimmed;
    writeBackendMarker(installDir, marker);
  }
  if (record || marker) backendsChanged();
  return !!record || !!marker;
}

export function renameCompiledBackend(name: string): boolean {
  if (!current || current.stage !== 'done') return false;
  return renameBackendLabel(
    current.installedFolder ?? compiledFolderName(current.options.ref),
    name,
  );
}

// A folder name the user types has to survive being a path segment, so the
// text is reduced to what one can hold: letters, digits, dot, dash,
// underscore, with whitespace and separators turned into dashes. The `source-`
// prefix is kept on whatever is left — it is what marks a folder as a build
// Synapse compiled here, and what keeps it from ever colliding with a
// downloadable release target. Null when nothing usable is left.
// (Exported for the folder-name test.)
export function compileFolderFromName(name: string): string | null {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '')
    // A dot-dot segment would climb out of the backend directory.
    .replace(/\.{2,}/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '')
    .slice(0, 64);
  if (!cleaned) return null;
  return cleaned.startsWith('source-') ? cleaned : `source-${cleaned}`;
}

// Moving the install folder itself, not just its label: the binaries, the
// marker inside them and the settings record all have to land in the new
// place together, and a folder Synapse is currently running from cannot move
// out from under the server. Returns the folder in use afterwards, so the
// caller can show the truth whether the move happened or not.
// (Exported for the rename test.)
export function renameBackendFolder(
  from: string,
  to: string,
): { folder: string; renamed: boolean; error?: string } {
  const target = compileFolderFromName(to);
  if (!target) {
    return {
      folder: from,
      renamed: false,
      error: 'That name has nothing a folder can be called.',
    };
  }
  if (target === from) return { folder: from, renamed: false };
  const settings = loadSettings();
  const backendDir = getBackendDir(settings);
  const fromDir = path.join(backendDir, from);
  const toDir = path.join(backendDir, target);
  if (settings.selectedBackend === from) {
    return {
      folder: from,
      renamed: false,
      error:
        'Synapse is running that backend right now — switch to another ' +
        'one before renaming its folder.',
    };
  }
  if (fs.existsSync(toDir)) {
    return {
      folder: from,
      renamed: false,
      error: `Another backend is already in ${target}. Choose a different name.`,
    };
  }
  try {
    fs.renameSync(fromDir, toDir);
  } catch (error) {
    return {
      folder: from,
      renamed: false,
      error: `The folder could not be renamed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  // Record, marker id and the marker file (which lives inside the folder) all
  // follow the move. backendInventory keys its records by folder, and the
  // marker's id is what a selected backend matches against.
  const record = (settings.backendDownloads ?? []).find(
    (entry) => entry.folder === from,
  );
  if (record) {
    record.folder = target;
    record.id = target;
    saveSettings(settings);
  }
  const marker = readBackendMarker(toDir);
  if (marker) {
    marker.id = target;
    marker.target = target;
    writeBackendMarker(toDir, marker);
  }
  if (current && current.installedFolder === from) {
    current.installedFolder = target;
    broadcastState(current);
  }
  backendsChanged();
  return { folder: target, renamed: true };
}

export function renameCompiledBackendFolder(name: string): {
  folder: string;
  renamed: boolean;
  error?: string;
} {
  if (!current || current.stage !== 'done') {
    return { folder: '', renamed: false, error: 'No finished compile.' };
  }
  return renameBackendFolder(
    current.installedFolder ?? compiledFolderName(current.options.ref),
    name,
  );
}

// The done screen's Finish button ends the story: the finished run is dropped
// so the next Developer ▸ Compile llama.cpp opens on a blank overview instead
// of replaying the last done screen (and the top-bar hammer goes with it). A
// run still working is never touched — cancelling is its own honest action.
export function resetCompile(): boolean {
  if (!current) return false;
  const terminal: CompileState['stage'][] = [
    'idle',
    'done',
    'failed',
    'cancelled',
  ];
  if (!terminal.includes(current.stage)) return false;
  current = null;
  return true;
}

function assertNotCancelled(run: CompileRun): void {
  if (run.cancelled) throw new Error('Compile cancelled');
}

// ---------------------------------------------------------------------------
// Stage 1: source. GitHub builds a source archive for every tag, so no git is
// needed: one HTTPS download, extracted once per ref.
// ---------------------------------------------------------------------------

function compileRoot(backendDir: string): string {
  // Dot-prefixed so the backend inventory never mistakes it for an install,
  // and shared with the download sweep's naming style.
  return path.join(backendDir, '.source-build');
}

async function fetchSource(
  run: CompileRun,
  win: BrowserWindow | null,
  root: string,
): Promise<string> {
  const { ref } = run.options;
  const srcDir = path.join(root, `src-${ref}`);
  if (fs.existsSync(path.join(srcDir, 'CMakeLists.txt'))) {
    pushLog(
      run,
      win,
      `Source for ${ref} already downloaded, reusing it.`,
      'out',
    );
    return srcDir;
  }
  fs.rmSync(srcDir, { recursive: true, force: true });
  fs.mkdirSync(srcDir, { recursive: true });

  const url = sourceArchiveUrl(ref);
  const archive = path.join(root, `.src-${ref}.tar.gz.part`);
  try {
    pushLog(run, win, `Downloading source archive for ${ref}…`, 'out');
    await downloadFileTo(url, archive, {
      onBytes: (downloaded, total) => {
        if (!win || win.isDestroyed() || total === 0) return;
        if (downloaded % (8 * 1024 * 1024) < 64 * 1024) {
          pushLog(
            run,
            win,
            `…${(downloaded / 1024 / 1024).toFixed(0)} of ${(total / 1024 / 1024).toFixed(0)} MB`,
            'out',
          );
        }
      },
      isCancelled: () => run.cancelled,
    });
    assertNotCancelled(run);
    pushLog(run, win, 'Extracting source…', 'out');
    // The archive's top folder is `llama.cpp-<ref>/`; strip:1 folds it into
    // srcDir so the CMakeLists.txt lives directly inside.
    await tar.x({ file: archive, cwd: srcDir, strip: 1 });
  } finally {
    fs.rmSync(archive, { force: true });
  }
  if (!fs.existsSync(path.join(srcDir, 'CMakeLists.txt'))) {
    throw new Error(
      `The ${ref} archive did not contain a llama.cpp source tree — is ` +
        `${ref} a real llama.cpp tag?`,
    );
  }
  return srcDir;
}

// ---------------------------------------------------------------------------
// Stages 2+3: cmake configure and build. Both stream their real output into
// the run's log ring; both are spawned (not exec'd) so the modal sees a live
// build, and cancelCompile can kill the whole process tree.
// ---------------------------------------------------------------------------

function runCmake(
  run: CompileRun,
  win: BrowserWindow | null,
  cmakeBinary: string,
  args: string[],
  options: { env?: Record<string, string | undefined> } = {},
): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    pushLog(run, win, `${path.basename(cmakeBinary)} ${args.join(' ')}`, 'out');
    const child = spawn(cmakeBinary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env,
    });
    run.child = child;
    let output = '';
    const capture = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 64 * 1024) output = output.slice(-32 * 1024);
    };
    const emit = (chunk: Buffer, stream: 'out' | 'err') => {
      capture(chunk);
      chunk
        .toString()
        .split('\n')
        .forEach((line) => pushLog(run, win, line, stream));
    };
    child.stdout.on('data', (chunk: Buffer) => emit(chunk, 'out'));
    child.stderr.on('data', (chunk: Buffer) => emit(chunk, 'err'));
    child.on('error', (error) => {
      run.child = null;
      reject(error);
    });
    child.on('close', (code) => {
      run.child = null;
      if (run.cancelled) {
        reject(new Error('Compile cancelled'));
        return;
      }
      resolve({ code: code ?? -1, output });
    });
  });
}

// A build folder is a cmake contract: CMakeCache.txt pins the generator and
// every -D flag, and re-running with different assumptions produces errors
// ("Could not find requested generator: 'Ninja'", "generator platform: x64")
// that name tools the user never asked for. That happens when the folder was
// configured by an older Synapse run, with different GPU checkboxes or edited
// flags, or even by another tool entirely. Recognise that class of failure and
// hit configure once more against a clean folder rather than fail the whole run.
const FOREIGN_CACHE_PATTERN =
  /Could not find requested generator|does not match the generator used previously|generator platform:/i;

// Stamp file next to the build folder holding the exact configure argv that
// produced it. Reuse across runs is only safe while the command matches —
// so the stamp is the command itself, edited flags and toolkit paths and all.
function configureStampPath(root: string, ref: string): string {
  return path.join(root, `.configure-${ref}.json`);
}

function resetStaleBuildDir(
  run: CompileRun,
  win: BrowserWindow | null,
  root: string,
  buildDir: string,
  ref: string,
  args: string[],
): void {
  if (!fs.existsSync(buildDir)) return;
  const stamp = configureStampPath(root, ref);
  let previous: string | null = null;
  try {
    previous = fs.readFileSync(stamp, 'utf8');
  } catch {
    previous = null;
  }
  if (previous === JSON.stringify(args)) return;
  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.rmSync(stamp, { force: true });
  pushLog(
    run,
    win,
    previous
      ? 'The configure command changed since this build folder was created — ' +
          'starting the folder over.'
      : 'Build folder was not configured by this Synapse — starting clean.',
    'out',
  );
}

async function configureBuild(
  run: CompileRun,
  win: BrowserWindow | null,
  cmakeBinary: string,
  srcDir: string,
  buildDir: string,
  root: string,
  env?: Record<string, string | undefined>,
): Promise<number> {
  const args = () =>
    cmakeConfigureArgs(
      run.options,
      { sourceDir: srcDir, buildDir },
      process.platform as ToolchainPlatform,
      run.toolkits,
    );
  resetStaleBuildDir(run, win, root, buildDir, run.options.ref, args());
  let result = await runCmake(run, win, cmakeBinary, args(), { env });
  if (result.code !== 0 && FOREIGN_CACHE_PATTERN.test(result.output)) {
    pushLog(
      run,
      win,
      'The build folder was configured for a different generator — ' +
        'clearing it and configuring once more.',
      'out',
    );
    fs.rmSync(buildDir, { recursive: true, force: true });
    result = await runCmake(run, win, cmakeBinary, args(), { env });
  }
  if (result.code === 0) {
    fs.writeFileSync(
      configureStampPath(root, run.options.ref),
      JSON.stringify(args()),
    );
  }
  return result.code;
}

// ---------------------------------------------------------------------------
// Toolkits the options name, and the exact configure command that would run.
// The modal shows (and may edit) the command before starting, and its
// pre-flight errors point at real paths — so both ask main, which knows the
// tools directory and the system installs, rather than guessing in the UI.
// ---------------------------------------------------------------------------

function sourceBuildRoot(backendDir: string): string {
  return compileRoot(backendDir);
}

function buildPaths(
  root: string,
  ref: string,
): {
  sourceDir: string;
  buildDir: string;
} {
  return {
    sourceDir: path.join(root, `src-${ref}`),
    buildDir: path.join(root, `build-${ref}`),
  };
}

// Where this machine already has the toolkits the options ask for. Managed
// copies get explicit cmake cache variables (no registry/env behind them);
// Linux system packages answer '/' — FindVulkan finds those on its own.
function resolveToolkits(options: CompileOptions): ToolkitPaths {
  const platform = process.platform as ToolchainPlatform;
  const toolkits: ToolkitPaths = {};
  if (options.vulkan && platform !== 'darwin') {
    const root = findVulkanRoot(platform);
    if (root && root !== '/') toolkits.vulkanRoot = root;
  }
  if (options.cuda && platform !== 'darwin') {
    const toolkit = findCudaToolkit();
    if (toolkit) toolkits.cudaRoot = toolkit.root;
  }
  return toolkits;
}

function normalizeOptions(options: RendererCompileOptions): CompileOptions {
  return {
    ref: (options.ref || getLlamaVersion()).trim(),
    vulkan: !!options.vulkan,
    cuda: !!options.cuda,
    cudaFaQuants: !!options.cudaFaQuants,
    cudaAllGpus: !!options.cudaAllGpus,
    flagsText: options.flagsText ?? null,
    keepSource: !!options.keepSource,
  };
}

/**
 * Housekeeping at the end of a successful run: by default the checkout and
 * its build tree are removed — together they dwarf the installed backend,
 * and they only pay off for an incremental rebuild of the very same ref,
 * which is exactly what the keep-source option opts into. Failed and
 * cancelled runs never call this: the retry wants what is on disk.
 * (Exported for the scratch-cleanup test.)
 */
export function cleanupCompileScratch(
  root: string,
  ref: string,
  keepSource: boolean,
): void {
  if (keepSource) return;
  const paths = buildPaths(root, ref);
  fs.rmSync(paths.buildDir, { recursive: true, force: true });
  fs.rmSync(paths.sourceDir, { recursive: true, force: true });
}

/** The exact configure command for these options, for the modal to show. */
export function previewConfigureArgs(
  options: RendererCompileOptions,
): string[] {
  const full = normalizeOptions(options);
  const root = sourceBuildRoot(getBackendDir(loadSettings()));
  return cmakeConfigureArgs(
    full,
    buildPaths(root, full.ref),
    process.platform as ToolchainPlatform,
    resolveToolkits(full),
  );
}

// ---------------------------------------------------------------------------
// Stage 4: install. Collect the three binaries and their shared libraries from
// the build tree into a staging folder, verify the trio, then swap it in with
// the same commitStagedBackend a downloaded backend uses.
// ---------------------------------------------------------------------------

// (Exported for the collection tests.)
export function collectCompiledArtifacts(
  buildDir: string,
  stageDir: string,
  platform?: 'win32' | 'darwin' | 'linux',
  cudaBinDirs: string[] = [],
): string[] {
  const plat = platform ?? (process.platform as 'win32' | 'darwin' | 'linux');
  // Where cmake drops the binaries: build/bin on single-config generators,
  // build/bin/Release on the Windows multi-config one. Scan both and let
  // whichever exists supply the files.
  const binDirs = [
    path.join(buildDir, 'bin', 'Release'),
    path.join(buildDir, 'bin'),
    buildDir,
  ].filter((dir) => fs.existsSync(dir));

  const exe = plat === 'win32' ? '.exe' : '';
  const wanted = new Set(COMPILE_TARGETS.map((target) => `${target}${exe}`));
  const copied: string[] = [];
  fs.mkdirSync(stageDir, { recursive: true });

  const dynamic = /\.(dll|dylib|so(\.\d+)*)$/;
  const seen = new Set<string>();
  const readDir = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  binDirs.forEach((dir) => {
    readDir(dir)
      .filter((entry) => entry.isFile() || entry.isSymbolicLink())
      .filter((entry) => wanted.has(entry.name) || dynamic.test(entry.name))
      .filter((entry) => !seen.has(entry.name))
      .forEach((entry) => {
        seen.add(entry.name);
        fs.copyFileSync(
          path.join(dir, entry.name),
          path.join(stageDir, entry.name),
        );
        copied.push(entry.name);
        if (process.platform !== 'win32' && wanted.has(entry.name)) {
          fs.chmodSync(path.join(stageDir, entry.name), 0o755);
        }
      });
  });

  // A CUDA-compiled ggml-cuda.dll links cudart/cuBLAS dynamically — the
  // build only saw their import libs. The real runtime DLLs live in the
  // toolkit, and llama.cpp's own CUDA releases ship them beside the exe for
  // exactly this reason; without them the backend starts and instantly dies
  // with a "dll not found" error the user cannot debug. NVIDIA's redist
  // archives keep the C toolkits' DLLs under bin/x64 while plain bin/ holds
  // the compiler tools, so every candidate folder gets scanned.
  const runtimeDll = new RegExp(
    `^(${CUDA_RUNTIME_DLL_PREFIXES.join('|')}).*\\.dll$`,
    'i',
  );
  cudaBinDirs.forEach((cudaBinDir) => {
    if (!fs.existsSync(cudaBinDir)) return;
    readDir(cudaBinDir)
      .filter((entry) => entry.isFile() && runtimeDll.test(entry.name))
      .filter((entry) => !seen.has(entry.name))
      .forEach((entry) => {
        seen.add(entry.name);
        fs.copyFileSync(
          path.join(cudaBinDir, entry.name),
          path.join(stageDir, entry.name),
        );
        copied.push(entry.name);
      });
  });

  const missing = COMPILE_TARGETS.filter(
    (target) => !seen.has(`${target}${exe}`),
  );
  if (missing.length > 0) {
    throw new Error(
      `The build did not produce: ${missing.join(', ')}. ` +
        'The compile may have failed earlier in the log.',
    );
  }
  return copied;
}

function installCompiledBackend(
  run: CompileRun,
  win: BrowserWindow | null,
  backendDir: string,
  buildDir: string,
): string {
  // One folder per compiled build, not per ref: source-<ref> keeps its
  // first build, and a recompile of the same ref installs beside it as
  // source-<ref>-2, -3… Each gets its own marker, settings record and name,
  // and each can be renamed or uninstalled on its own.
  const folder = nextCompiledFolder(run.options.ref, (candidate) =>
    fs.existsSync(path.join(backendDir, candidate)),
  );
  // Same dot-scratch naming the download installs use, so sweepBackendScratch
  // reclaims this folder if a later install starts while it lingers.
  const stageDir = path.join(backendDir, `.${folder}.install-tmp`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  pushLog(
    run,
    win,
    'Collecting llama-server, llama-fit-params and llama-gguf-split…',
    'out',
  );
  // When CUDA was compiled in, its runtime libraries must ride along too
  // (see collectCompiledArtifacts). Only managed toolkits are collected: a
  // system toolkit sits in a machine-wide PATH-installed location already.
  const toolkit = run.options.cuda ? findCudaToolkit() : null;
  const cudaBinDirs =
    toolkit && toolkit.managed
      ? [path.join(toolkit.root, 'bin'), path.join(toolkit.root, 'bin', 'x64')]
      : [];
  const copied = collectCompiledArtifacts(
    buildDir,
    stageDir,
    undefined,
    cudaBinDirs,
  );
  pushLog(
    run,
    win,
    `Collected ${copied.length} file(s) from the build tree.`,
    'out',
  );

  commitStagedBackend(backendDir, folder, stageDir);

  const installedAt = new Date().toISOString();
  // GPU types in the label from the start: even if the user never touches
  // the name on the done screen, the picker says what this build contains.
  // A second build of the same ref carries its folder slot (#2) in the name,
  // so the two are tellable apart before anyone edits anything.
  const label = compiledBackendLabel(
    run.options.ref,
    run.options,
    process.platform as ToolchainPlatform,
    folder,
  );
  const settings = loadSettings();
  const others = (settings.backendDownloads ?? []).filter(
    (record) => record.folder !== folder,
  );
  settings.backendDownloads = [
    ...others,
    { id: folder, label, folder, version: run.options.ref, installedAt },
  ];
  saveSettings(settings);
  writeBackendMarker(path.join(backendDir, folder), {
    id: folder,
    label,
    llamaVersion: run.options.ref,
    synapseVersion: getSynapseVersion(),
    installedAt,
    target: folder,
    assets: [`source archive ${run.options.ref}`],
  });
  return folder;
}

// ---------------------------------------------------------------------------
// The run itself
// ---------------------------------------------------------------------------

export async function startCompile(
  win: BrowserWindow | null,
  options: RendererCompileOptions,
): Promise<CompileState> {
  if (
    current &&
    current.stage !== 'idle' &&
    current.stage !== 'done' &&
    current.stage !== 'failed' &&
    current.stage !== 'cancelled'
  ) {
    throw new Error('A compile is already running.');
  }

  const ref = (options.ref || getLlamaVersion()).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(ref)) {
    throw new Error(`${ref} is not a usable llama.cpp tag or branch name.`);
  }

  const fullOptions = normalizeOptions(options);
  const cmakeBinary = await resolveCmakeBinary();
  const backendDir = getBackendDir(loadSettings());
  const root = compileRoot(backendDir);
  fs.mkdirSync(root, { recursive: true });

  const run: CompileRun = {
    options: fullOptions,
    toolkits: resolveToolkits(fullOptions),
    stage: 'source',
    startedAt: Date.now(),
    child: null,
    cancelled: false,
    log: [],
  };
  current = run;
  broadcastState(run);

  try {
    // Checkboxes whose toolkit is missing are rejected BEFORE the source
    // download: cmake would only discover it minutes later, buried in a
    // call stack. Synapse installs the toolkits itself when the box is
    // ticked, so arriving here without one means the tool page was skipped
    // or an install failed — say so instead of pretending it can proceed.
    if (run.options.cuda) {
      const toolkit = findCudaToolkit();
      if (!toolkit) {
        throw new Error(
          'CUDA is checked, but no CUDA compiler (nvcc) is installed yet. ' +
            'Go back to the tools page and download it, or uncheck CUDA.',
        );
      }
      run.toolkits.cudaRoot = toolkit.root;
      if (!(await ninjaUsable())) {
        throw new Error(
          'The CUDA build uses the Ninja build tool, which is not installed ' +
            'yet. Go back to the tools page and download CUDA again, or ' +
            'uncheck CUDA.',
        );
      }
      const ninja = resolveNinjaBinary();
      if (ninja !== 'ninja') run.toolkits.makeProgram = ninja;
    }
    if (
      run.options.vulkan &&
      process.platform !== 'darwin' &&
      !findVulkanRoot(process.platform as ToolchainPlatform)
    ) {
      throw new Error(
        'Vulkan is checked, but the Vulkan SDK is not installed yet — ' +
          'llama.cpp compiles its Vulkan backend from the SDK, not just ' +
          'from the graphics driver. Go back to the tools page and ' +
          'download it, or uncheck Vulkan for a CPU build.',
      );
    }

    // nvcc calls cl.exe by name, so a CUDA build must run inside the
    // Visual Studio developer environment; every other path keeps the
    // default environment (the VS generator needs no prompt).
    const buildEnv =
      run.options.cuda && process.platform === 'win32'
        ? await getMsvcEnvironment()
        : undefined;

    await fetchSource(run, win, root);
    assertNotCancelled(run);

    setStage(run, win, 'configure', 'Configuring the build with CMake…');
    const paths = buildPaths(root, ref);
    const configureCode = await configureBuild(
      run,
      win,
      cmakeBinary,
      paths.sourceDir,
      paths.buildDir,
      root,
      buildEnv,
    );
    if (configureCode !== 0) {
      throw new Error(
        'CMake could not configure the build. The output above names what ' +
          'is missing — usually the C++ compiler.',
      );
    }
    assertNotCancelled(run);

    setStage(
      run,
      win,
      'build',
      'Building llama-server (this is the long part)…',
    );
    const jobs = Math.max(1, os.cpus().length);
    const build = await runCmake(
      run,
      win,
      cmakeBinary,
      cmakeBuildArgs(
        { buildDir: paths.buildDir },
        process.platform as ToolchainPlatform,
        jobs,
        run.options,
      ),
      { env: buildEnv },
    );
    if (build.code !== 0) {
      throw new Error(
        'The compile stopped with an error. Scroll the output above: the ' +
          'first real error line says which file failed.',
      );
    }
    assertNotCancelled(run);

    setStage(run, win, 'install', 'Installing the compiled backend…');
    const folder = installCompiledBackend(run, win, backendDir, paths.buildDir);
    run.installedFolder = folder;
    backendsChanged();

    // The binaries are installed, so the scratch is a choice, not a residue.
    if (run.options.keepSource) {
      log('source kept — recompiling', ref, 'starts incrementally');
    } else {
      cleanupCompileScratch(root, ref, false);
      log('source removed —', paths.sourceDir);
    }

    setStage(
      run,
      win,
      'done',
      `Installed as ${folder}. Name it on the next screen, then pick it in the chat.`,
    );
    log('done', ref, '->', folder);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stage = run.cancelled ? 'cancelled' : 'failed';
    setStage(run, win, stage as CompileState['stage'], undefined, message);
    pushLog(run, win, message, 'err');
    if (stage === 'failed') log('failed:', message);
  }

  return getCompileState() as CompileState;
}
