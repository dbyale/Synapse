// Runs the toolchain plan defined in src/shared/toolchain.ts: detects the
// tools a from-source llama.cpp build needs, and installs the missing ones.
// Two kinds of install, matching the plan's blurb promises:
//
//   • cmake — downloaded from a pinned, checksum-verified Kitware archive into
//     Synapse's own tools directory. No elevation, and an uninstall is one
//     folder delete.
//   • compiler — handed to the platform's own installer (VS Build Tools
//     bootstrapper / xcode-select --install / distro package manager). This is
//     the only step that can raise an administrator prompt, and every path
//     stays honest about that in the UI before it runs.
//
// Progress arrives as events on the callback the IPC layer wires to the
// renderer; cancellation is a shared "why did you stop me" predicate checked
// between phases.
import { app } from 'electron';
import { execFile, spawn } from 'child_process';
import https from 'https';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import * as tar from 'tar';
import util from 'util';
import * as yauzl from 'yauzl';
import { loadSettings } from './settings';
import {
  CUDA_VERSION,
  CMAKE_VERSION,
  COMPILER_BLURB,
  MIN_CMAKE,
  NINJA_VERSION,
  TOOL_BLURB,
  VULKAN_SDK_INSTALL_MB,
  VULKAN_SDK_SHA256,
  VULKAN_SDK_URL,
  VULKAN_SDK_VERSION,
  VS_BUILD_TOOLS_ARGS,
  VS_BUILD_TOOLS_URL,
  VS_VC_COMPONENT,
  LINUX_VULKAN_PACKAGES,
  cmakeAssetFor,
  cmakeDownloadUrl,
  cudaDownloadUrl,
  cudaPackagesFor,
  linuxElevatedInstallArgs,
  linuxElevatedInstallArgsWith,
  linuxFallbackCommand,
  linuxPackageManagerFor,
  linuxVulkanFallbackCommand,
  ninjaAssetFor,
  ninjaDownloadUrl,
  parseCmakeVersion,
  parseCompilerVersion,
  parseNvccVersion,
  parseSemver,
  parseVswherePaths,
  semverAtLeast,
  vulkanInstallArgs,
  type LinuxPackageManager,
  type ToolId,
  type ToolchainPlatform,
} from '../shared/toolchain';
import type {
  ToolProbe,
  ToolProgressEvent,
  ToolchainProbe,
} from '../renderer/preload.d';

const execFileAsync = util.promisify(execFile);

export function getDefaultToolsDir(): string {
  return path.join(app.getPath('userData'), 'tools');
}

export function getToolsDir(): string {
  const settings = loadSettings();
  return settings.toolsDirectory || getDefaultToolsDir();
}

function log(...args: unknown[]) {
  console.log('[toolchain]', ...args);
}

// ---------------------------------------------------------------------------
// Downloading (cmake archive, VS bootstrapper). Small and honest: https with
// the handful of redirects GitHub/aka.ms issue, streamed to disk with byte
// progress so the modal can show a percentage.
// ---------------------------------------------------------------------------

export interface DownloadHandlers {
  onBytes?: (downloaded: number, total: number) => void;
  isCancelled?: () => boolean;
}

export function downloadFileTo(
  url: string,
  dest: string,
  handlers: DownloadHandlers = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const run = (target: string, redirects: number) => {
      const request = https.get(
        target,
        { headers: { 'User-Agent': 'synapse-toolchain' } },
        (response) => {
          const { statusCode } = response;
          if (
            statusCode &&
            statusCode >= 300 &&
            statusCode < 400 &&
            response.headers.location &&
            redirects > 0
          ) {
            response.resume();
            run(response.headers.location, redirects - 1);
            return;
          }
          if (statusCode !== 200) {
            response.resume();
            reject(new Error(`${url} responded ${statusCode}`));
            return;
          }
          const total =
            parseInt(response.headers['content-length'] ?? '0', 10) || 0;
          let downloaded = 0;
          const out = fs.createWriteStream(dest);
          response.on('data', (chunk: Buffer) => {
            downloaded += chunk.length;
            handlers.onBytes?.(downloaded, total);
            if (handlers.isCancelled?.()) {
              response.destroy();
              out.destroy();
              fs.rmSync(dest, { force: true });
              reject(new Error('Download cancelled'));
            }
          });
          response.pipe(out);
          out.on('finish', () => out.close(() => resolve()));
          out.on('error', reject);
          response.on('error', reject);
        },
      );
      request.on('error', reject);
    };
    run(url, 5);
  });
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function managedCmakePath(): string {
  const exe = process.platform === 'win32' ? 'cmake.exe' : 'cmake';
  // The unpacked archive keeps its own layout (cmake-<ver>-windows-x86_64/bin,
  // CMake.app/Contents/bin), so probe the folder we install into by remembering
  // it on disk: any `cmake-*` folder with a working bin counts.
  const root = getToolsDir();
  if (!fs.existsSync(root)) return '';
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    // Unreadable tools dir: treated as no managed cmake.
    return '';
  }
  const candidates = entries.filter((entry) => entry.startsWith('cmake-'));
  const hit = candidates
    .map((entry) => {
      const candidate = path.join(root, entry);
      // The archives keep their own layout when unpacked: the Windows zips
      // wrap everything in a `cmake-<ver>-windows-x86_64/` folder, the mac
      // tarball in `CMake.app/`, the linux tarballs extract flat. Probe each.
      const spots = [
        path.join(candidate, 'bin', exe),
        path.join(candidate, 'CMake.app', 'Contents', 'bin', 'cmake'),
      ];
      try {
        fs.readdirSync(candidate)
          .filter((inner) => inner.startsWith('cmake-'))
          .forEach((inner) =>
            spots.push(path.join(candidate, inner, 'bin', exe)),
          );
      } catch {
        // Not a directory we can descend into; the direct spots still count.
      }
      return spots.find((spot) => fs.existsSync(spot));
    })
    .find((spot) => spot);
  return hit ?? '';
}

function formatSemver(version: {
  major: number;
  minor: number;
  patch: number;
}): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

async function probeVersionOf(binary: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binary, ['--version'], {
      timeout: 10000,
    });
    const parsed = parseCmakeVersion(stdout) ?? parseCompilerVersion(stdout);
    return parsed ? formatSemver(parsed) : null;
  } catch {
    return null;
  }
}

// A cmake-* folder in the tools dir that holds no runnable binary is junk by
// definition: it can only be an interrupted or badly extracted install (like
// the flattened-zip layout this code used to produce, where cmake.exe sat
// without its Modules/ sibling). The probe deletes those instead of leaving
// broken binaries around — and unlike managedCmakePath, it never treats one
// as a hit.
function pruneBrokenManagedCmakeDirs(): void {
  const root = getToolsDir();
  if (!fs.existsSync(root)) return;
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  entries
    .filter((entry) => entry.startsWith('cmake-'))
    .forEach((entry) => {
      const dir = path.join(root, entry);
      const exe = process.platform === 'win32' ? 'cmake.exe' : 'cmake';
      const spots = [
        path.join(dir, 'bin', exe),
        path.join(dir, 'CMake.app', 'Contents', 'bin', 'cmake'),
      ];
      if (!spots.some((spot) => fs.existsSync(spot))) {
        log('pruning broken cmake folder', dir);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
}

async function probeCmake(): Promise<ToolProbe> {
  pruneBrokenManagedCmakeDirs();
  const managed = managedCmakePath();
  let version: string | null = null;
  let source = '';
  if (managed) {
    version = await probeVersionOf(managed);
    if (version) source = managed;
  }
  if (!version) {
    version = await probeVersionOf('cmake');
    if (version) source = 'PATH';
  }
  const semver = version ? parseSemver(version) : null;
  const tooOld = !!semver && !semverAtLeast(semver, MIN_CMAKE);
  return {
    id: 'cmake',
    name: 'CMake',
    found: !!semver && !tooOld,
    version,
    tooOld,
    blurb: TOOL_BLURB.cmake,
    elevationRequired: false,
    installSizeMB: 40,
    source,
  };
}

function vswherePath(): string {
  const programFiles =
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  return path.join(
    programFiles,
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe',
  );
}

async function probeWindowsCompiler(): Promise<ToolProbe> {
  const blurb = COMPILER_BLURB.win32;
  const base = {
    id: 'compiler' as ToolId,
    name: 'C++ compiler (Visual Studio Build Tools)',
    blurb,
    elevationRequired: true,
    installSizeMB: 6000,
  };
  const vswhere = vswherePath();
  if (!fs.existsSync(vswhere)) {
    return { ...base, found: false, version: null, source: '' };
  }
  try {
    const { stdout } = await execFileAsync(
      vswhere,
      [
        '-products',
        '*',
        '-requires',
        VS_VC_COMPONENT,
        '-property',
        'installationPath',
      ],
      { timeout: 15000 },
    );
    const installs = parseVswherePaths(stdout);
    if (installs.length === 0) {
      return { ...base, found: false, version: null, source: '' };
    }
    let version: string | null = null;
    try {
      const { stdout: v } = await execFileAsync(
        vswhere,
        ['-latest', '-property', 'installationVersion'],
        { timeout: 15000 },
      );
      version = v.trim().split(/\r?\n/)[0] || null;
    } catch {
      // Version is cosmetic here; presence of the workload is the finding.
    }
    return { ...base, found: true, version, source: installs[0] };
  } catch {
    return { ...base, found: false, version: null, source: '' };
  }
}

async function probeMacCompiler(): Promise<ToolProbe> {
  const base = {
    id: 'compiler' as ToolId,
    name: 'C++ compiler (Xcode Command Line Tools)',
    blurb: COMPILER_BLURB.darwin,
    elevationRequired: false,
    installSizeMB: 1500,
  };
  try {
    const { stdout } = await execFileAsync('xcode-select', ['-p'], {
      timeout: 10000,
    });
    const pathValue = stdout.trim();
    const version = await probeVersionOf('clang');
    return {
      ...base,
      found: true,
      version,
      source: pathValue || 'Xcode Command Line Tools',
    };
  } catch {
    return { ...base, found: false, version: null, source: '' };
  }
}

function readOsRelease(): string {
  try {
    return fs.readFileSync('/etc/os-release', 'utf8');
  } catch {
    return '';
  }
}

async function probeLinuxCompiler(): Promise<ToolProbe> {
  const base = {
    id: 'compiler' as ToolId,
    name: 'C/C++ compiler and make (system packages)',
    blurb: COMPILER_BLURB.linux,
    elevationRequired: true,
    installSizeMB: 500,
  };
  let version: string | null = null;
  let source = '';
  // First compiler that answers wins. Probes are sequential on purpose: they
  // each spawn a process, and parallel `--version` calls add nothing.
  const candidates = ['cc', 'gcc', 'clang'];
  let index = 0;
  while (index < candidates.length && !version) {
    const candidate = candidates[index];
    index += 1;
    // eslint-disable-next-line no-await-in-loop -- see above
    const found = await probeVersionOf(candidate);
    if (found) {
      version = found;
      source = candidate;
    }
  }
  // The configure step falls back to Unix Makefiles whenever ninja is not
  // around, so make is part of the compiler row: a machine with a compiler but
  // without make cannot build either.
  const make = await probeVersionOf('make');
  const manager = linuxPackageManagerFor(readOsRelease());
  const found = !!version && !!make;
  return {
    ...base,
    found,
    version,
    source: source
      ? `${source} (${manager ?? 'unknown distro'})`
      : (manager ?? ''),
    fallbackCommand: manager
      ? linuxFallbackCommand(manager)
      : 'install a C/C++ compiler, make and cmake with your distribution’s package manager',
  };
}

// ---------------------------------------------------------------------------
// GPU build toolkits: where they live, and probes as first-class rows.
// Neither is a driver — llama.cpp compiles ggml-vulkan from the Vulkan SDK's
// headers/import lib and ggml-cuda from nvcc + cuBLAS headers. Synapse
// installs both itself (private folders under the tools dir) when their box
// is ticked, but a machine that already has either system-wide is used as-is:
// the probe finds managed first, then system.
// ---------------------------------------------------------------------------

const MANAGED_VULKAN_PREFIX = `VulkanSDK-${VULKAN_SDK_VERSION}`;

export function managedVulkanDir(): string {
  return path.join(getToolsDir(), MANAGED_VULKAN_PREFIX);
}

function vulkanRootUsable(root: string, platform: ToolchainPlatform): boolean {
  if (platform === 'win32') {
    return (
      fs.existsSync(path.join(root, 'Include', 'vulkan', 'vulkan_core.h')) &&
      fs.existsSync(path.join(root, 'Lib', 'vulkan-1.lib'))
    );
  }
  return fs.existsSync(path.join(root, 'include', 'vulkan', 'vulkan_core.h'));
}

/**
 * Root of a usable Vulkan SDK: Synapse's private copy first, then the system
 * one (VULKAN_SDK env, C:\VulkanSDK\*, or a distro-wide header set). '' when
 * there is none — Linux system packages need no root passed to cmake, so the
 * hit is the bare boolean marker '/', which callers treat as "no cache vars".
 */
export function findVulkanRoot(
  platform: ToolchainPlatform = process.platform as ToolchainPlatform,
): string {
  if (platform === 'darwin') return '';
  const managed = managedVulkanDir();
  if (vulkanRootUsable(managed, platform)) return managed;
  const env = process.env.VULKAN_SDK;
  if (env && vulkanRootUsable(env, platform)) return env;
  if (platform === 'win32') {
    try {
      const hit = fs
        .readdirSync('C:\\VulkanSDK')
        .map((entry) => path.join('C:\\VulkanSDK', entry))
        .find((dir) => vulkanRootUsable(dir, platform));
      if (hit) return hit;
    } catch {
      // No C:\VulkanSDK; fall through.
    }
    return '';
  }
  // Linux: distro packages put the headers where FindVulkan already looks.
  return fs.existsSync('/usr/include/vulkan/vulkan_core.h') ? '/' : '';
}

export function managedCudaDir(): string {
  return path.join(getToolsDir(), `cuda-${CUDA_VERSION}`);
}

export interface CudaToolkit {
  root: string;
  nvcc: string;
  managed: boolean;
}

/** Synapse's assembled toolkit first, then the system install (PATH or the
 *  well-known Program Files home). null when CUDA cannot build here. */
export function findCudaToolkit(): CudaToolkit | null {
  const exe = process.platform === 'win32' ? 'nvcc.exe' : 'nvcc';
  const managedRoot = managedCudaDir();
  const managedNvcc = path.join(managedRoot, 'bin', exe);
  // A managed toolkit only counts as complete when it holds what llama.cpp's
  // CUDA backend actually compiles against: nvcc itself and nvml.h, which
  // ggml-cuda.cu includes for GPU telemetry. A toolkit assembled before the
  // nvml package was pinned lacks it — treat it as not installed so the CUDA
  // row offers a rebuild (installCuda rebuilds the folder whole) instead of
  // letting the compile die at ggml-cuda.cu with C1083.
  if (
    fs.existsSync(managedNvcc) &&
    fs.existsSync(path.join(managedRoot, 'include', 'nvml.h'))
  )
    return { root: managedRoot, nvcc: managedNvcc, managed: true };
  const toolkitRoot = 'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA';
  try {
    const hit = fs
      .readdirSync(toolkitRoot)
      .map((entry) => path.join(toolkitRoot, entry))
      .find((dir) => fs.existsSync(path.join(dir, 'bin', exe)));
    if (hit)
      return { root: hit, nvcc: path.join(hit, 'bin', exe), managed: false };
  } catch {
    // No system toolkit folder; the PATH probe below still runs.
  }
  return null;
}

async function nvccVersionOf(nvcc: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(nvcc, ['--version'], {
      timeout: 15000,
    });
    const parsed = parseNvccVersion(stdout);
    return parsed ? formatSemver(parsed) : null;
  } catch {
    return null;
  }
}

export async function probeVulkan(
  platform: ToolchainPlatform = process.platform as ToolchainPlatform,
): Promise<ToolProbe> {
  const base = {
    id: 'vulkan' as ToolId,
    name: 'Vulkan SDK (GPU backend)',
    blurb: TOOL_BLURB.vulkan,
    elevationRequired: false,
    installSizeMB: VULKAN_SDK_INSTALL_MB,
  };
  const root = findVulkanRoot(platform);
  if (root) {
    return { ...base, found: true, version: null, source: root };
  }
  if (platform === 'linux') {
    const manager = linuxPackageManagerFor(readOsRelease());
    return {
      ...base,
      found: false,
      version: null,
      source: '',
      installSizeMB: 50,
      fallbackCommand: manager
        ? linuxVulkanFallbackCommand(manager)
        : 'install the Vulkan loader development package',
    };
  }
  return { ...base, found: false, version: null, source: '' };
}

export async function probeCuda(): Promise<ToolProbe> {
  const base = {
    id: 'cuda' as ToolId,
    name: 'CUDA compiler (nvcc)',
    blurb: TOOL_BLURB.cuda,
    elevationRequired: false,
    installSizeMB: 500,
  };
  const toolkit = findCudaToolkit();
  if (toolkit) {
    const version = await nvccVersionOf(toolkit.nvcc);
    if (version || toolkit.managed) {
      return { ...base, found: true, version, source: toolkit.root };
    }
  }
  // Not in a known folder — PATH still counts for a custom install.
  const version = await nvccVersionOf('nvcc');
  if (version) return { ...base, found: true, version, source: 'PATH' };
  const linux = process.platform === 'linux';
  return {
    ...base,
    found: false,
    version: null,
    source: '',
    // The archive-assembling install is Windows-only; other systems get an
    // honest pointer instead of a button that would only fail.
    fallbackCommand: linux
      ? 'install the CUDA Toolkit from developer.nvidia.com (or compile with Vulkan instead)'
      : undefined,
  };
}

function managedNinjaPath(): string {
  const exe = process.platform === 'win32' ? 'ninja.exe' : 'ninja';
  const candidate = path.join(getToolsDir(), `ninja-${NINJA_VERSION}`, exe);
  return fs.existsSync(candidate) ? candidate : '';
}

/** Resolved ninja for the CUDA path: managed first, then PATH. '' for none. */
export function resolveNinjaBinary(): string {
  return managedNinjaPath() || 'ninja';
}

// True when *some* ninja the CUDA build could use: the managed copy, or one
// already on PATH (an advanced user's own install counts too).
export async function ninjaUsable(): Promise<boolean> {
  if (managedNinjaPath()) return true;
  try {
    await execFileAsync('ninja', ['--version'], { timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

export function probeVulkanSdk(
  platform: ToolchainPlatform = process.platform as ToolchainPlatform,
): boolean {
  return !!findVulkanRoot(platform);
}

export async function probeNvcc(): Promise<boolean> {
  if (findCudaToolkit()) return true;
  return !!(await nvccVersionOf('nvcc'));
}

export async function probeToolchain(): Promise<ToolchainProbe> {
  const platform = process.platform as ToolchainPlatform;
  const cmake = await probeCmake();
  let compiler: ToolProbe;
  if (platform === 'win32') compiler = await probeWindowsCompiler();
  else if (platform === 'darwin') compiler = await probeMacCompiler();
  else compiler = await probeLinuxCompiler();
  // macOS gets Metal from the system compiler; the GPU toolkit rows would
  // only ever be able to say "not available here", so they are not shown.
  const tools: ToolProbe[] = [cmake, compiler];
  if (platform !== 'darwin') {
    const [vulkan, cuda] = await Promise.all([
      probeVulkan(platform),
      probeCuda(),
    ]);
    tools.push(vulkan, cuda);
  }
  return { platform, arch: process.arch, tools };
}

// ---------------------------------------------------------------------------
// The MSVC environment. The Visual Studio generator finds its tools through
// MSBuild without a developer prompt, but nvcc launches `cl` by name — so a
// CUDA build must run inside the environment vcvars64.bat sets. Capturing
// `set` after vcvars is the documented, instance-agnostic way to get it:
// it follows whichever VS install vswhere reports, every edition and path.
// ---------------------------------------------------------------------------

async function findVsInstallation(): Promise<string> {
  const vswhere = vswherePath();
  if (!fs.existsSync(vswhere)) return '';
  try {
    const { stdout } = await execFileAsync(
      vswhere,
      [
        '-products',
        '*',
        '-requires',
        VS_VC_COMPONENT,
        '-property',
        'installationPath',
      ],
      { timeout: 15000 },
    );
    return parseVswherePaths(stdout)[0] ?? '';
  } catch {
    return '';
  }
}

export async function getMsvcEnvironment(): Promise<
  Record<string, string | undefined> | undefined
> {
  if (process.platform !== 'win32') return undefined;
  const vsRoot = await findVsInstallation();
  if (!vsRoot) return undefined;
  const vcvars = path.join(vsRoot, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  if (!fs.existsSync(vcvars)) return undefined;
  // The composite line (`call "..." >nul 2>&1 && set`) must reach cmd.exe
  // verbatim: execFile's normal quoting escapes the embedded quotes for MSVC
  // argv rules, and cmd does not understand backslash-escaped quotes — the
  // call dies with a bare "Command failed". vswhere reports this path, so
  // no user input reaches the command line, but refuse any path carrying cmd
  // metacharacters rather than pasting it in.
  if (/["&|<>%^]/.test(vcvars)) return undefined;
  const { stdout } = await execFileAsync(
    'cmd.exe',
    ['/c', `call "${vcvars}" >nul 2>&1 && set`],
    { windowsVerbatimArguments: true, timeout: 180000 },
  );
  const env: Record<string, string | undefined> = { ...process.env };
  stdout
    .split(/\r?\n/)
    .map((line) => /^([^=]+)=(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => !!match)
    .forEach(([, name, value]) => {
      env[name] = value;
    });
  return env;
}

// ---------------------------------------------------------------------------
// Installing
// ---------------------------------------------------------------------------

export interface ToolInstallHandlers {
  onEvent: (event: ToolProgressEvent) => void;
  isCancelled: () => boolean;
}

// Unzips while PRESERVING the archive's directory layout — unlike
// binaryDownloads.extractZip, which flattens entries to bare filenames. That
// flattening is deliberate for llama.cpp release assets (a bag of exes and
// DLLs), but fatal here: CMake's layout is the product. A cmake.exe stripped
// of its share/cmake-x.y/Modules sibling dies with "Could not find CMAKE_ROOT"
// on its very first configure. `strip` drops Kitware's single wrapper folder
// (cmake-<ver>-windows-x86_64/ etc.), matching the tar branch's strip: 1.
function extractZipTree(
  zipPath: string,
  destDir: string,
  strip: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      zipPath,
      { lazyEntries: true, autoClose: false },
      (openErr, zipfile) => {
        if (openErr || !zipfile) {
          reject(openErr ?? new Error(`Failed to open ${zipPath}`));
          return;
        }
        const fail = (err: Error) => {
          zipfile.close();
          reject(err);
        };
        zipfile.on('entry', (entry: yauzl.Entry) => {
          const parts = entry.fileName
            .split(/[\\/]/)
            .filter((part) => part && part !== '.');
          if (entry.fileName.endsWith('/') || parts.length <= strip) {
            zipfile.readEntry();
            return;
          }
          const outPath = path.join(destDir, ...parts.slice(strip));
          // Zip-slip guard: nothing may escape destDir ('..' chains etc.).
          if (
            !path.resolve(outPath).startsWith(path.resolve(destDir) + path.sep)
          ) {
            fail(new Error(`Unsafe path in ${path.basename(zipPath)}`));
            return;
          }
          zipfile.openReadStream(entry, (streamErr, readStream) => {
            if (streamErr) {
              fail(streamErr);
              return;
            }
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            const outStream = fs.createWriteStream(outPath);
            outStream.on('finish', () => {
              zipfile.readEntry();
            });
            readStream.on('error', fail);
            outStream.on('error', fail);
            readStream.pipe(outStream);
          });
        });
        zipfile.on('end', () => {
          zipfile.close();
          resolve();
        });
        zipfile.on('error', fail);
        zipfile.readEntry();
      },
    );
  });
}

async function installCmake(handlers: ToolInstallHandlers): Promise<void> {
  const asset = cmakeAssetFor(
    process.platform as ToolchainPlatform,
    process.arch,
  );
  if (!asset) throw new Error('No managed CMake build for this platform');
  const toolsDir = getToolsDir();
  fs.mkdirSync(toolsDir, { recursive: true });
  const archive = path.join(toolsDir, `.${asset.file}.part`);
  try {
    handlers.onEvent({
      id: 'cmake',
      phase: 'downloading',
      message: `Downloading ${asset.file}…`,
    });
    await downloadFileTo(cmakeDownloadUrl(asset), archive, {
      onBytes: (downloaded, total) =>
        handlers.onEvent({
          id: 'cmake',
          phase: 'downloading',
          downloadedBytes: downloaded,
          totalBytes: total,
        }),
      isCancelled: handlers.isCancelled,
    });

    handlers.onEvent({
      id: 'cmake',
      phase: 'verifying',
      message: 'Verifying checksum…',
    });
    const actual = await sha256File(archive);
    if (actual !== asset.sha256) {
      throw new Error(
        `CMake archive checksum mismatch (got ${actual.slice(0, 12)}…) — ` +
          'the download was corrupted, try again.',
      );
    }

    handlers.onEvent({
      id: 'cmake',
      phase: 'extracting',
      message: 'Extracting…',
    });
    const dest = path.join(toolsDir, `cmake-${CMAKE_VERSION}`);
    // Drop every previous cmake-* folder, working or not: an interrupted or
    // badly extracted install must never linger where the probe could find a
    // half-functioning cmake.exe again.
    fs.readdirSync(toolsDir)
      .filter((entry) => entry.startsWith('cmake-'))
      .forEach((entry) =>
        fs.rmSync(path.join(toolsDir, entry), { recursive: true, force: true }),
      );
    fs.mkdirSync(dest, { recursive: true });
    if (asset.kind === 'zip') {
      await extractZipTree(archive, dest, 1);
    } else {
      await tar.x({ file: archive, cwd: dest, strip: 1 });
    }
    const binary = path.join(dest, asset.binPath);
    if (fs.existsSync(binary)) fs.chmodSync(binary, 0o755);
  } finally {
    fs.rmSync(archive, { force: true });
  }

  const version = await probeVersionOf(managedCmakePath());
  if (!version) {
    throw new Error('CMake was installed but does not run — try again.');
  }
  handlers.onEvent({
    id: 'cmake',
    phase: 'done',
    message: `CMake ${version} installed into Synapse's tools folder.`,
  });
}

// Spawns a program and resolves on exit; stderr is collected for the error
// message only (progress UI belongs to whatever window we elevate).
function runToEnd(
  command: string,
  args: string[],
  options: { env?: Record<string, string | undefined> } = {},
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: options.env,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-32 * 1024);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

async function installWindowsCompiler(
  handlers: ToolInstallHandlers,
): Promise<void> {
  const toolsDir = getToolsDir();
  fs.mkdirSync(toolsDir, { recursive: true });
  const bootstrapper = path.join(toolsDir, '.vs_buildtools.exe');
  try {
    handlers.onEvent({
      id: 'compiler',
      phase: 'downloading',
      message: 'Downloading the Microsoft Build Tools installer…',
    });
    await downloadFileTo(VS_BUILD_TOOLS_URL, bootstrapper, {
      onBytes: (downloaded, total) =>
        handlers.onEvent({
          id: 'compiler',
          phase: 'downloading',
          downloadedBytes: downloaded,
          totalBytes: total,
        }),
      isCancelled: handlers.isCancelled,
    });

    handlers.onEvent({
      id: 'compiler',
      phase: 'elevated',
      message:
        'Windows will now ask for administrator access. The installer opens ' +
        'its own progress window — keep this dialog open until it finishes.',
    });
    // Start-Process -Verb RunAs -Wait is the documented way to cross the UAC
    // boundary from a non-elevated process; -Wait keeps this call alive so
    // the modal's row reflects the real installer, not just the hand-off.
    const quoted = VS_BUILD_TOOLS_ARGS.map((a) => `'${a}'`).join(',');
    const { code, stderr } = await runToEnd('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Start-Process -FilePath '${bootstrapper}' -ArgumentList ${quoted} -Verb RunAs -Wait`,
    ]);
    if (handlers.isCancelled()) throw new Error('Install cancelled');
    if (code !== 0) {
      // 1223 is the exit code Windows stamps when the UAC consent was
      // declined; name it so the user knows the prompt was answered "no".
      throw new Error(
        stderr.includes('1223') || code === null
          ? 'The administrator prompt was cancelled or could not appear. ' +
              'Run the installer yourself, then click Check again.'
          : `The Build Tools installer exited with code ${code}.`,
      );
    }
  } finally {
    fs.rmSync(bootstrapper, { force: true });
  }

  const after = await probeWindowsCompiler();
  if (!after.found) {
    throw new Error(
      'The installer finished but no C++ toolchain was found. Open Visual ' +
        'Studio Installer and confirm the “Desktop development with C++” ' +
        'workload is installed.',
    );
  }
  handlers.onEvent({
    id: 'compiler',
    phase: 'done',
    message: 'Compiler found.',
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function installMacCompiler(
  handlers: ToolInstallHandlers,
): Promise<void> {
  handlers.onEvent({
    id: 'compiler',
    phase: 'elevated',
    message:
      'macOS will show its own Command Line Tools prompt. Click Install ' +
      'there — the download is over a gigabyte and Synapse waits for it.',
  });
  try {
    await runToEnd('xcode-select', ['--install']);
  } catch {
    throw new Error(
      'Could not open the Command Line Tools installer. Install it ' +
        'yourself with `xcode-select --install`, then click Check again.',
    );
  }
  // xcode-select --install returns immediately; Apple's UI does the work.
  // Poll until the tools appear, so the modal's row can say "waiting".
  const deadline = Date.now() + 45 * 60 * 1000;
  while (Date.now() < deadline) {
    if (handlers.isCancelled()) throw new Error('Install cancelled');
    // eslint-disable-next-line no-await-in-loop -- deliberate polling
    const after = await probeMacCompiler();
    if (after.found) {
      handlers.onEvent({
        id: 'compiler',
        phase: 'done',
        message: 'Command Line Tools found.',
      });
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- deliberate polling
    await sleep(5000);
  }
  throw new Error(
    'Still waiting for the Command Line Tools after 45 minutes. Check the ' +
      'Apple installer window, or run `xcode-select --install` yourself.',
  );
}

async function installLinuxCompiler(
  handlers: ToolInstallHandlers,
): Promise<void> {
  const manager: LinuxPackageManager | null =
    linuxPackageManagerFor(readOsRelease());
  if (!manager) {
    throw new Error(
      'This distribution is not recognised, so Synapse will not guess how to ' +
        'install packages. Install a C/C++ compiler and make with your ' +
        'package manager, then click Check again.',
    );
  }
  handlers.onEvent({
    id: 'compiler',
    phase: 'elevated',
    message:
      'Your system will ask for your password (administrator access) to ' +
      'install the compiler packages through the package manager.',
  });
  try {
    const { code } = await runToEnd(
      'pkexec',
      linuxElevatedInstallArgs(manager),
      { env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } },
    );
    if (code !== 0) {
      // 126: authentication dismissed; 127: pkexec itself refused.
      throw new Error(
        `The package manager exited with code ${code}. ` +
          `You can run: ${linuxFallbackCommand(manager)}`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('ENOENT')) {
      throw new Error(
        'This system has no graphical administrator prompt (pkexec). Run ' +
          `this in a terminal: ${linuxFallbackCommand(manager)}`,
      );
    }
    throw error;
  }
  const after = await probeLinuxCompiler();
  if (!after.found) {
    throw new Error(
      'The package manager ran but no compiler was found afterwards. Try ' +
        `again from a terminal: ${linuxFallbackCommand(manager)}`,
    );
  }
  handlers.onEvent({
    id: 'compiler',
    phase: 'done',
    message: 'Compiler found.',
  });
}

// One streamed, checksum-verified download into the tools folder. Shared by
// cmake/vulkan/cuda/ninja: the file lands as a dot-hidden .part so a crashed
// run leaves junk the probes ignore, and the sha must match the pin before
// anything unpacks or runs.
async function downloadPinned(
  url: string,
  dest: string,
  sha256: string,
  label: string,
  handlers: ToolInstallHandlers,
  id: ToolId,
): Promise<void> {
  handlers.onEvent({
    id,
    phase: 'downloading',
    message: `Downloading ${label}…`,
  });
  await downloadFileTo(url, dest, {
    onBytes: (downloaded, total) =>
      handlers.onEvent({
        id,
        phase: 'downloading',
        downloadedBytes: downloaded,
        totalBytes: total,
      }),
    isCancelled: handlers.isCancelled,
  });
  handlers.onEvent({
    id,
    phase: 'verifying',
    message: 'Verifying checksum…',
  });
  const actual = await sha256File(dest);
  if (actual !== sha256) {
    throw new Error(
      `${label} checksum mismatch (got ${actual.slice(0, 12)}…) — the ` +
        'download was corrupted, try again.',
    );
  }
}

// The Vulkan SDK row: LunarG's own installer, run unattended with the flags
// its Getting Started page documents, into a private tools folder. copy_only=1
// means no registry keys, no layers, no system PATH edits — and with the
// target folder user-writable, no elevation. If a machine's security posture
// still refuses (Qt's installer elevates itself when it insists), retry once
// across the UAC boundary, matching the compiler row's honesty.
async function installVulkan(handlers: ToolInstallHandlers): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error(
      'The managed Vulkan SDK install is Windows-only; on other systems the ' +
        'distro package provides what the Vulkan backend compiles against.',
    );
  }
  const toolsDir = getToolsDir();
  fs.mkdirSync(toolsDir, { recursive: true });
  const installer = path.join(toolsDir, '.vulkansdk-installer.exe.part');
  const dest = managedVulkanDir();
  try {
    await downloadPinned(
      VULKAN_SDK_URL,
      installer,
      VULKAN_SDK_SHA256,
      `Vulkan SDK ${VULKAN_SDK_VERSION}`,
      handlers,
      'vulkan',
    );
    fs.rmSync(dest, { recursive: true, force: true });
    handlers.onEvent({
      id: 'vulkan',
      phase: 'extracting',
      message: 'Running the SDK installer (files only — no system changes)…',
    });
    const args = vulkanInstallArgs(dest);
    let { code } = await runToEnd(installer, args);
    if (code !== 0 && !handlers.isCancelled()) {
      handlers.onEvent({
        id: 'vulkan',
        phase: 'elevated',
        message:
          'The SDK installer asked for permission to continue — approve the ' +
          'prompt if it appears.',
      });
      const quoted = args.map((a) => `'${a}'`).join(',');
      ({ code } = await runToEnd('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Start-Process -FilePath '${installer}' -ArgumentList ${quoted} -Verb RunAs -Wait`,
      ]));
    }
    if (handlers.isCancelled()) throw new Error('Install cancelled');
    if (!vulkanRootUsable(dest, 'win32')) {
      fs.rmSync(dest, { recursive: true, force: true });
      throw new Error(
        code === 0
          ? 'The SDK installer finished but its files did not land intact. ' +
              'Try again.'
          : `The Vulkan SDK installer exited with code ${code}. It needs a ` +
              'few hundred MB free in Synapse’s tools folder.',
      );
    }
  } finally {
    fs.rmSync(installer, { force: true });
  }
  handlers.onEvent({
    id: 'vulkan',
    phase: 'done',
    message: `Vulkan SDK ${VULKAN_SDK_VERSION} installed into Synapse’s tools folder.`,
  });
}

// The Linux Vulkan row: one dev package through the same elevated
// package-manager path as the compiler row.
async function installVulkanLinux(
  handlers: ToolInstallHandlers,
): Promise<void> {
  const manager = linuxPackageManagerFor(readOsRelease());
  if (!manager) {
    throw new Error(
      'This distribution is not recognised, so Synapse will not guess how to ' +
        'install the Vulkan development package. Install it yourself (on ' +
        'Debian/Ubuntu: sudo apt-get install libvulkan-dev), then click ' +
        'Check again.',
    );
  }
  handlers.onEvent({
    id: 'vulkan',
    phase: 'elevated',
    message:
      'Your system will ask for your password (administrator access) once, ' +
      'to install the Vulkan loader package.',
  });
  const { code } = await runToEnd(
    'pkexec',
    linuxElevatedInstallArgsWith(manager, LINUX_VULKAN_PACKAGES[manager]),
    { env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } },
  );
  if (code !== 0) {
    throw new Error(
      `The package manager exited with code ${code}. You can run: ${linuxVulkanFallbackCommand(
        manager,
      )}`,
    );
  }
  if (!probeVulkanSdk('linux')) {
    throw new Error(
      'The package manager ran but the Vulkan headers are still missing. ' +
        `Try again from a terminal: ${linuxVulkanFallbackCommand(manager)}`,
    );
  }
  handlers.onEvent({
    id: 'vulkan',
    phase: 'done',
    message: 'Vulkan development package installed.',
  });
}

// The CUDA row: assemble the toolkit from NVIDIA's redistributable archives.
// Every zip is checksum-pinned from NVIDIA's own redistrib JSON; each lands
// unpacked into one merged tools/cuda-<ver> folder. Nothing runs elevated,
// nothing touches the driver, and an interrupted run is simply re-downloaded
// (the folder is rebuilt whole). Ninja rides along: the CUDA build path needs
// that generator (see cmakeGenerator), and ninja is smaller than any other
// download in this row.
async function installCuda(handlers: ToolInstallHandlers): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error(
      'The managed CUDA install is Windows-only. On other systems install ' +
        'the CUDA Toolkit yourself and click Check again — or compile with ' +
        'Vulkan instead.',
    );
  }
  const packages = cudaPackagesFor('win32', process.arch);
  if (packages.length === 0) {
    throw new Error(
      `No pinned CUDA ${CUDA_VERSION} archives for ${process.arch}.`,
    );
  }
  const toolsDir = getToolsDir();
  const dest = managedCudaDir();
  fs.mkdirSync(toolsDir, { recursive: true });
  // Rebuild whole: a half-assembled toolkit (interrupted run) must never be
  // probed as a usable nvcc again.
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  try {
    /* eslint-disable no-restricted-syntax, no-await-in-loop -- packages
       download strictly serial on purpose: one progress bar at a time keeps
       the modal's per-package percentages honest, and the shared temp folder
       stays small no matter how many packages there are. */
    for (const pkg of packages) {
      if (handlers.isCancelled()) throw new Error('Install cancelled');
      const archive = path.join(toolsDir, `.cuda-${pkg.name}.zip.part`);
      try {
        await downloadPinned(
          cudaDownloadUrl(pkg),
          archive,
          pkg.sha256,
          `CUDA ${pkg.name}`,
          handlers,
          'cuda',
        );
        handlers.onEvent({
          id: 'cuda',
          phase: 'extracting',
          message: `Unpacking CUDA ${pkg.name}…`,
        });
        await extractZipTree(archive, dest, 1);
      } finally {
        fs.rmSync(archive, { force: true });
      }
    }
    /* eslint-enable no-restricted-syntax, no-await-in-loop */
  } catch (error) {
    if (error instanceof Error && error.message === 'Install cancelled') {
      fs.rmSync(dest, { recursive: true, force: true });
    }
    throw error;
  }

  // Ninja, the CUDA path's generator. One tiny archive, same pinned pattern.
  const ninja = ninjaAssetFor('win32', process.arch);
  if (!ninja) throw new Error(`No pinned ninja build for ${process.arch}.`);
  const ninjaDir = path.join(toolsDir, `ninja-${NINJA_VERSION}`);
  fs.rmSync(ninjaDir, { recursive: true, force: true });
  fs.mkdirSync(ninjaDir, { recursive: true });
  const ninjaArchive = path.join(toolsDir, `.ninja.zip.part`);
  try {
    await downloadPinned(
      ninjaDownloadUrl(ninja),
      ninjaArchive,
      ninja.sha256,
      `ninja ${NINJA_VERSION}`,
      handlers,
      'cuda',
    );
    await extractZipTree(ninjaArchive, ninjaDir, 0);
  } finally {
    fs.rmSync(ninjaArchive, { force: true });
  }

  const toolkit = findCudaToolkit();
  const version = toolkit ? await nvccVersionOf(toolkit.nvcc) : null;
  if (!toolkit || !version) {
    throw new Error(
      'The toolkit was assembled but nvcc does not run — try again, or ' +
        'install the CUDA Toolkit yourself and click Check again.',
    );
  }
  handlers.onEvent({
    id: 'cuda',
    phase: 'done',
    message: `CUDA ${version} compiler ready in Synapse’s tools folder.`,
  });
}

export async function installTool(
  id: ToolId,
  handlers: ToolInstallHandlers,
): Promise<void> {
  log('install', id);
  if (id === 'cmake') return installCmake(handlers);
  if (id === 'vulkan') {
    return process.platform === 'linux'
      ? installVulkanLinux(handlers)
      : installVulkan(handlers);
  }
  if (id === 'cuda') return installCuda(handlers);
  const platform = process.platform as ToolchainPlatform;
  if (platform === 'win32') return installWindowsCompiler(handlers);
  if (platform === 'darwin') return installMacCompiler(handlers);
  return installLinuxCompiler(handlers);
}

/** Resolved cmake executable for the build step (managed first, then PATH). */
export async function resolveCmakeBinary(): Promise<string> {
  const managed = managedCmakePath();
  if (managed) return managed;
  const version = await probeVersionOf('cmake');
  if (version) return 'cmake';
  throw new Error(
    'CMake is not installed. Install it from the tools step before compiling.',
  );
}
