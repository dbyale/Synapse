// Pure definitions behind the from-source backend build (Developer ▸ Compile
// llama.cpp): pinned downloads for the tools Synapse manages itself, version
// parsers for tool detection, per-platform install plans, and the exact cmake
// command lines the build step runs. No electron, no child_process, no fs —
// main/toolchain.ts and main/backendCompile.ts execute what this describes,
// and src/__tests__/toolchainPlan.test.ts pins the behaviour here.

export type ToolchainPlatform = 'win32' | 'darwin' | 'linux';

// The tools the compile may need. llama.cpp is CMake-only (upstream removed
// the plain make build years ago), and a C/C++ compiler is the compiler. git
// is not on the list: the source arrives as a GitHub source archive over
// HTTPS. ninja only appears on the CUDA path — the Visual Studio generator
// needs NVIDIA's own VS integration to compile .cu files, and the redistributable
// toolkit Synapse assembles does not ship it, so CUDA builds use Ninja (the
// generator llama.cpp's own CUDA releases are cut with). The GPU toolkits are
// rows too because Synapse downloads them itself when their box is ticked:
// nothing here asks the user to go install something elsewhere.
export type ToolId = 'cmake' | 'compiler' | 'vulkan' | 'cuda';

// ---------------------------------------------------------------------------
// Pinned tool downloads. These are the archives Synapse downloads and installs
// itself, so they carry version + SHA-256 like the Python runtime does: the
// checksum makes "downloaded the right thing" checkable, and the version pin
// means a toolchain install from a year ago reproduces.
// ---------------------------------------------------------------------------

export const CMAKE_VERSION = '4.5.2';

export interface CmakeAsset {
  /** Release asset name on Kitware/CMake. */
  file: string;
  /** From the release's own cmake-<ver>-SHA-256.txt. */
  sha256: string;
  /** Archive format: 'zip' unpacks with the zip path, 'tar.gz' with tar. */
  kind: 'zip' | 'tar.gz';
  /** Where the cmake binary sits relative to the unpacked root. */
  binPath: string;
}

export function cmakeAssetFor(
  platform: ToolchainPlatform,
  arch: string,
): CmakeAsset | null {
  const windows = arch === 'arm64';
  if (platform === 'win32') {
    return windows
      ? {
          file: `cmake-${CMAKE_VERSION}-windows-arm64.zip`,
          // Same release's SHA-256.txt as the x64 line below.
          sha256:
            '696fd67ef8458fa2884e2f04062045d042be4cd6eff7340bb1103dda5cdeca81',
          kind: 'zip',
          binPath: 'bin/cmake.exe',
        }
      : {
          file: `cmake-${CMAKE_VERSION}-windows-x86_64.zip`,
          sha256:
            '146cb18047db605762c0ac1297fc52236d6d03ac0b866a40bbd680534d96d01d',
          kind: 'zip',
          binPath: 'bin/cmake.exe',
        };
  }
  if (platform === 'darwin') {
    return {
      file: `cmake-${CMAKE_VERSION}-macos-universal.tar.gz`,
      sha256:
        '55d0cc30ab949dfa074a84cce5b90b45554ed035e032cd6470bc8dae09e86778',
      kind: 'tar.gz',
      binPath: 'CMake.app/Contents/bin/cmake',
    };
  }
  // Linux: the portable tar.gz is the fallback for a machine that already has a
  // compiler but no cmake, so the whole toolchain install stays unprivileged.
  return arch === 'arm64'
    ? {
        file: `cmake-${CMAKE_VERSION}-linux-aarch64.tar.gz`,
        sha256:
          '293b43e1be5c99147cdbe5eac3b217991df9da70657f45f04bf017d809faf553',
        kind: 'tar.gz',
        binPath: 'bin/cmake',
      }
    : {
        file: `cmake-${CMAKE_VERSION}-linux-x86_64.tar.gz`,
        sha256:
          '0a00a79ae6bf9f829d9b88a9b1a770db7a5d6fc188cc18cdec698916ec9c257a',
        kind: 'tar.gz',
        binPath: 'bin/cmake',
      };
}

export function cmakeDownloadUrl(asset: CmakeAsset): string {
  return `https://github.com/Kitware/CMake/releases/download/v${CMAKE_VERSION}/${asset.file}`;
}

// Windows C/C++ compiler: Microsoft's Build Tools bootstrapper. It is a small
// web installer, so its bytes change with every servicing run upstream and no
// checksum is pinned — unlike the cmake archive above, which is a fixed file on
// a fixed release. The installer writes into Program Files, which is why this
// is the one tool whose install asks for administrator access.
export const VS_BUILD_TOOLS_URL =
  'https://aka.ms/vs/17/release/vs_buildtools.exe';

// VCTools workload = compiler + linker + Windows SDK, --includeRecommended to
// pull the MSVC toolchain and re-do not the optional extras. --passive keeps
// upstream's own progress window visible (the download is gigabytes and a
// silent install would look like a hang); --norestart so building is never
// interrupted by a surprise reboot.
export const VS_BUILD_TOOLS_ARGS: string[] = [
  '--passive',
  '--norestart',
  '--wait',
  '--add',
  'Microsoft.VisualStudio.Workload.VCTools',
  '--includeRecommended',
];

// The component vswhere checks for: a VS install counts as found only when its
// C++ toolchain is actually there, not when VS exists with another workload.
export const VS_VC_COMPONENT = 'Microsoft.VisualStudio.Workload.VCTools';

// ---------------------------------------------------------------------------
// Vulkan SDK (the ggml-vulkan build dependency, NOT the graphics driver).
// llama.cpp 1.2+ compiles its Vulkan backend from the SDK's headers and import
// library and builds Shaderc from its own vendored copy — find_package(Vulkan)
// hard-fails without them. The LunarG installer is a Qt Installer Framework
// binary with a documented unattended mode; `copy_only=1` makes it just drop
// files into --root without touching the registry, layers or system PATH, so
// the SDK can live inside Synapse's tools folder. Pinned from the SHA table on
// vulkan.lunarg.com/sdk/home (Windows row for this version).
// ---------------------------------------------------------------------------

export const VULKAN_SDK_VERSION = '1.4.370.0';

export const VULKAN_SDK_URL =
  `https://sdk.lunarg.com/sdk/download/${VULKAN_SDK_VERSION}/` +
  `windows/vulkansdk-windows-X64-${VULKAN_SDK_VERSION}.exe`;

export const VULKAN_SDK_SHA256 =
  '05b984f7279c82b5e4cee9db326ade1f759230fa07a37f5f1f486f158f3a4102';

/** ~264 MB download; the SDK's own installer measured 1.23 GB unpacked. */
export const VULKAN_SDK_SIZE_MB = 264;
export const VULKAN_SDK_INSTALL_MB = 1230;

export function vulkanInstallArgs(rootDir: string): string[] {
  return [
    '--root',
    rootDir,
    '--accept-licenses',
    '--default-answer',
    '--confirm-command',
    'install',
    'copy_only=1',
  ];
}

// ---------------------------------------------------------------------------
// CUDA Toolkit, assembled from NVIDIA's redistributable component archives —
// the same files the official installer unpacks, but plain zips with published
// SHA-256s (redistrib_13.5.1.json on developer.download.nvidia.com). Installing
// through them needs no administrator: Synapse merges the few components
// ggml-cuda compiles against into one toolkit folder of its own. nvcc needs a
// handful of runtime helpers (cuobjdump/nvprune) beyond the compiler proper,
// and cuBLAS headers+import libs are the largest piece.
// ---------------------------------------------------------------------------

export const CUDA_VERSION = '13.5.1';

export interface CudaPackage {
  name: string;
  /** Path under https://developer.download.nvidia.com/compute/cuda/redist/ */
  path: string;
  /** From NVIDIA's own redistrib_<version>.json for this exact file. */
  sha256: string;
  sizeMB: number;
}

const CUDA_REDIST_BASE =
  'https://developer.download.nvidia.com/compute/cuda/redist/';

export function cudaDownloadUrl(pkg: CudaPackage): string {
  return CUDA_REDIST_BASE + pkg.path;
}

// The component versions inside 13.5.1 are independent of the toolkit version;
// these pins are the exact files redistrib_13.5.1.json names, because that
// file — not a moving "latest" — says which sha belongs to which name.
const CUDA_PACKAGES_WINDOWS: Record<'x64' | 'arm64', CudaPackage[]> = {
  x64: [
    {
      name: 'cccl',
      path: 'cccl/windows-x86_64/cccl-windows-x86_64-13.3.5.0.6-archive.zip',
      sha256:
        '33b31a28db58aff9bd0a60a53e8424086b65da0684dade8f3c81ff2ff6f6a563',
      sizeMB: 5,
    },
    {
      name: 'crt',
      path: 'cuda_crt/windows-x86_64/cuda_crt-windows-x86_64-13.5.79-archive.zip',
      sha256:
        'e4e5bd6e8cdacc935e85c82c26fca462cbfdd13eb73b6b4928e96c3f1cadcde9',
      sizeMB: 1,
    },
    {
      name: 'cudart',
      path: 'cuda_cudart/windows-x86_64/cuda_cudart-windows-x86_64-13.5.76-archive.zip',
      sha256:
        '63e35198e7eb0a07d109dd57806eeadc35df4234b18a0005e95243268a6309fa',
      sizeMB: 3,
    },
    {
      name: 'cublas',
      path: 'libcublas/windows-x86_64/libcublas-windows-x86_64-13.11.0.59-archive.zip',
      sha256:
        '4519f1f5e6db7659b2b586cdfbdffa27a1f67366b47f62adbf31a41b8c088ee8',
      sizeMB: 365,
    },
    {
      name: 'nvcc',
      path: 'cuda_nvcc/windows-x86_64/cuda_nvcc-windows-x86_64-13.5.79-archive.zip',
      sha256:
        'e65a7099659847ab60ab585a476a9650de67b5a62db1c54a29e628f171073090',
      sizeMB: 34,
    },
    {
      // nvcc's device half: cicc, ptxas and the libdevice bitcode live in
      // the toolkit's nvvm/ folder — without it nvcc compiles the host side
      // and then dies with "The system cannot find the path specified".
      name: 'nvvm',
      path: 'libnvvm/windows-x86_64/libnvvm-windows-x86_64-13.5.79-archive.zip',
      sha256:
        'b2181535fdbcb91887c3aa12db7d4decbc851b0d0d400b83994dc5dc036fc74b',
      sizeMB: 63,
    },
    {
      // ggml-cuda.cu includes <nvml.h> for GPU telemetry; the header and its
      // import lib live in this small package (the runtime nvml.dll itself
      // ships with the graphics driver). Without it the build dies at
      // ggml-cuda.cu: "fatal error C1083: Cannot open include file".
      name: 'nvml',
      path: 'cuda_nvml_dev/windows-x86_64/cuda_nvml_dev-windows-x86_64-13.5.79-archive.zip',
      sha256:
        'e140976f60cb702418db9a878b3b1d0d89dd04ccb554e5408fe3c3f58e499381',
      sizeMB: 1,
    },
    {
      name: 'cuobjdump',
      path: 'cuda_cuobjdump/windows-x86_64/cuda_cuobjdump-windows-x86_64-13.5.76-archive.zip',
      sha256:
        'e12226a285f4bdab436b2cb2b127716bf5c5ab901a4f7ee6ea6bf6314484050c',
      sizeMB: 7,
    },
    {
      name: 'nvprune',
      path: 'cuda_nvprune/windows-x86_64/cuda_nvprune-windows-x86_64-13.5.76-archive.zip',
      sha256:
        '99c962562e2a3c758f591655a75c0d4d36355f326ef456be6f564df93cc0410c',
      sizeMB: 11,
    },
  ],
  arm64: [
    {
      name: 'cccl',
      path: 'cccl/windows-arm64/cccl-windows-arm64-13.3.5.0.6-archive.zip',
      sha256:
        'b640d71365ed2f0c70de918f41ded5e84474f773cefeff094f395c5d1e5a7a53',
      sizeMB: 4,
    },
    {
      name: 'crt',
      path: 'cuda_crt/windows-arm64/cuda_crt-windows-arm64-13.5.79-archive.zip',
      sha256:
        '711fd5ef00d43375ea01d839e1c898dfb259d9478b5a91f1cd92eb824378a917',
      sizeMB: 1,
    },
    {
      name: 'cudart',
      path: 'cuda_cudart/windows-arm64/cuda_cudart-windows-arm64-13.5.76-archive.zip',
      sha256:
        '980c3bce1cbd91c662bfabf8206e6ac09492144110fcecd3fee03468eb7ada4a',
      sizeMB: 3,
    },
    {
      name: 'cublas',
      path: 'libcublas/windows-arm64/libcublas-windows-arm64-13.11.0.59-archive.zip',
      sha256:
        'a5ecda39bcd7b39cf376cf4c7fce69582c5fc0196c2edd9be3c2243d8cd42f45',
      sizeMB: 211,
    },
    {
      name: 'nvcc',
      path: 'cuda_nvcc/windows-arm64/cuda_nvcc-windows-arm64-13.5.79-archive.zip',
      sha256:
        '60d57aa7e28401d2745e93a2e2ee2d0acda95991ff35523ce0af9a6791753371',
      sizeMB: 31,
    },
    {
      name: 'nvvm',
      path: 'libnvvm/windows-arm64/libnvvm-windows-arm64-13.5.79-archive.zip',
      sha256:
        'f7bb1f00e28f358cbd4ba72d3acae15c1353fce8ff34211d0be79c41d41af885',
      sizeMB: 60,
    },
    {
      name: 'nvml',
      path: 'cuda_nvml_dev/windows-arm64/cuda_nvml_dev-windows-arm64-13.5.79-archive.zip',
      sha256:
        '47206d0387cdb8fdbf588a4dab7265365a117120cdacfd359fcf5e6ff20dd652',
      sizeMB: 1,
    },
    {
      name: 'cuobjdump',
      path: 'cuda_cuobjdump/windows-arm64/cuda_cuobjdump-windows-arm64-13.5.76-archive.zip',
      sha256:
        'bcf7af12a7a6a89b843be164abc4c5a86833868eaac212eb0fcd418c3036a1db',
      sizeMB: 7,
    },
    {
      name: 'nvprune',
      path: 'cuda_nvprune/windows-arm64/cuda_nvprune-windows-arm64-13.5.76-archive.zip',
      sha256:
        'd19316798cc8f67620a58333dba737b774c45ffa6515cfa2c0044bc9f88a4e18',
      sizeMB: 10,
    },
  ],
};

export function cudaPackagesFor(
  platform: ToolchainPlatform,
  arch: string,
): CudaPackage[] {
  if (platform !== 'win32') return [];
  return CUDA_PACKAGES_WINDOWS[arch === 'arm64' ? 'arm64' : 'x64'];
}

// The runtime DLLs a CUDA-compiled llama-server cannot start without: the
// build links against import libs, so the real libraries must ship beside the
// backend the same way the official CUDA llama.cpp zips bundle them.
export const CUDA_RUNTIME_DLL_PREFIXES = [
  'cudart64_',
  'cublas64_',
  'cublasLt64_',
];

// ---------------------------------------------------------------------------
// Ninja: only on the CUDA path (see ToolId comment). Pinned from the release's
// own checksum (verified against the downloaded asset at pin time).
// ---------------------------------------------------------------------------

export const NINJA_VERSION = '1.13.2';

export interface NinjaAsset {
  file: string;
  sha256: string;
  binPath: string;
}

export function ninjaAssetFor(
  platform: ToolchainPlatform,
  arch: string,
): NinjaAsset | null {
  if (platform !== 'win32') return null;
  return arch === 'arm64'
    ? {
        file: 'ninja-winarm64.zip',
        // Published alongside ninja-win.zip on the same release; hashed at
        // pin time like the cmake assets' release checksums.
        sha256:
          'e52f0bdef9dfb1003229dbd6508a508c4073fd017247002adc66e5e806cb0391',
        binPath: 'ninja.exe',
      }
    : {
        file: 'ninja-win.zip',
        sha256:
          '07fc8261b42b20e71d1720b39068c2e14ffcee6396b76fb7a795fb460b78dc65',
        binPath: 'ninja.exe',
      };
}

export function ninjaDownloadUrl(asset: NinjaAsset): string {
  return `https://github.com/ninja-build/ninja/releases/download/v${NINJA_VERSION}/${asset.file}`;
}

// ---------------------------------------------------------------------------
// Detection: version-string parsers. Each takes the raw stdout of a probe
// command and returns a comparable version or null.
// ---------------------------------------------------------------------------

export interface Semver {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemver(text: string): Semver | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return null;
  return {
    major: parseInt(m[1], 10),
    minor: parseInt(m[2], 10),
    patch: m[3] ? parseInt(m[3], 10) : 0,
  };
}

// "cmake version 4.5.2" (first line of `cmake --version`).
export function parseCmakeVersion(stdout: string): Semver | null {
  const line = stdout.split(/\r?\n/)[0] ?? '';
  if (!/cmake version/i.test(line)) return null;
  return parseSemver(line);
}

// llama.cpp's own cmake_minimum_required floor; anything older cannot
// configure it at all.
export const MIN_CMAKE: Semver = { major: 3, minor: 14, patch: 0 };

export function semverAtLeast(version: Semver, minimum: Semver): boolean {
  if (version.major !== minimum.major) return version.major > minimum.major;
  if (version.minor !== minimum.minor) return version.minor > minimum.minor;
  return version.patch >= minimum.patch;
}

// First line of `gcc --version` ("gcc (Ubuntu 13.2.0-13ubuntu1) 13.2.0"),
// `clang --version` ("Apple clang version 16.0.0 (clang-1600...)") or
// `cc --version`. The trailing standalone number is the compiler's own
// version; gcc-style lines repeat it, Apple clang says "version X".
export function parseCompilerVersion(stdout: string): Semver | null {
  const line = stdout.split(/\r?\n/)[0] ?? '';
  const versioned = /version\s+(\d+\.\d+(?:\.\d+)?)/i.exec(line);
  if (versioned) return parseSemver(versioned[1]);
  const trailing = /(\d+\.\d+(?:\.\d+)?)\s*$/.exec(line.trim());
  return trailing ? parseSemver(trailing[1]) : null;
}

// vswhere prints one installation path per line. A line is a usable compiler
// only with the -requires filter already applied; this just reduces output.
export function parseVswherePaths(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// `nvcc --version` ends with "Cuda compilation tools, release 13.5, V13.5.79".
// The release number is the toolkit version; the V number is the build.
export function parseNvccVersion(stdout: string): Semver | null {
  const release = /release\s+(\d+\.\d+)/i.exec(stdout);
  const build = /V(\d+\.\d+\.\d+)/i.exec(stdout);
  const fromBuild = build ? parseSemver(build[1]) : null;
  if (fromBuild) return fromBuild;
  return release ? parseSemver(`${release[1]}.0`) : null;
}

// ---------------------------------------------------------------------------
// Linux distro → package manager. Pure over /etc/os-release text; main reads
// the file and hands it here. Returns null for anything Synapse should not
// guess about (unknown distro → the modal shows the manual command instead of
// running one).
// ---------------------------------------------------------------------------

export type LinuxPackageManager = 'apt' | 'dnf' | 'pacman' | 'zypper';

// Package names differ per manager; these are the smallest sets that provide
// a C/C++ compiler, make, and cmake.
export const LINUX_PACKAGE_NAMES: Record<LinuxPackageManager, string[]> = {
  apt: ['build-essential', 'cmake'],
  dnf: ['gcc', 'gcc-c++', 'make', 'cmake'],
  pacman: ['base-devel', 'cmake'],
  zypper: ['patterns-base-devel', 'cmake'],
};

// On Linux the Vulkan build dependency is just the distro's loader package:
// FindVulkan is satisfied by its headers + libvulkan.so, and llama.cpp builds
// Shaderc itself from its vendored copy. No 1 GB LunarG SDK needed.
export const LINUX_VULKAN_PACKAGES: Record<LinuxPackageManager, string[]> = {
  apt: ['libvulkan-dev'],
  dnf: ['vulkan-headers', 'vulkan-loader-devel'],
  pacman: ['vulkan-headers', 'vulkan-loader'],
  zypper: ['vulkan-devel'],
};

const OS_RELEASE_ID_PATTERN = /^ID(?:_LIKE)?=["']?([^"'\n]+)["']?/gm;

export function linuxPackageManagerFor(
  osRelease: string,
): LinuxPackageManager | null {
  const ids = [...osRelease.matchAll(OS_RELEASE_ID_PATTERN)]
    .flatMap((m) => m[1].toLowerCase().split(/\s+/))
    .filter(Boolean);
  const has = (...wanted: string[]) => wanted.some((w) => ids.includes(w));
  // Debian order matters: debian and its derivatives are covered by ID_LIKE
  // chains (ubuntu → debian), so check families by membership, not first ID.
  if (has('ubuntu', 'debian', 'linuxmint', 'pop', 'elementary')) return 'apt';
  if (has('fedora', 'rhel', 'centos', 'rocky', 'alma')) return 'dnf';
  if (has('arch', 'manjaro', 'endeavouros')) return 'pacman';
  if (has('opensuse', 'suse', 'sles', 'tumbleweed')) return 'zypper';
  return null;
}

// Arguments for pkexec (graphical polkit prompt), i.e. what `pkexec <mgr>` is
// spawned with. The per-manager argv prefixes are data so the table is total —
// every LinuxPackageManager key exists, and the elevated call and the
// fallback text shown when it fails can never drift from each other.
const LINUX_INSTALL_CMD: Record<LinuxPackageManager, string[]> = {
  apt: ['apt-get', '-y', 'install'],
  dnf: ['dnf', '-y', 'install'],
  // -S with --needed: base-devel is commonly present even when the probe ran
  // before PATH was refreshed; plain -S would sit on a confirm prompt.
  pacman: ['pacman', '-S', '--needed', '--noconfirm'],
  zypper: ['zypper', '--non-interactive', 'install'],
};

// The pkexec-safe argv shape; an explicit package set lets the Vulkan row
// install its one dev package through the identical elevated path.
export function linuxElevatedInstallArgsWith(
  manager: LinuxPackageManager,
  packages: string[],
): string[] {
  return [...LINUX_INSTALL_CMD[manager], ...packages];
}

export function linuxElevatedInstallArgs(
  manager: LinuxPackageManager,
): string[] {
  return linuxElevatedInstallArgsWith(manager, LINUX_PACKAGE_NAMES[manager]);
}

// Shown verbatim in the modal when the elevated path fails (no pkexec on a
// headless box, or the prompt was dismissed) so the user can paste it into a
// terminal themselves.
export function linuxFallbackCommand(manager: LinuxPackageManager): string {
  return `sudo ${linuxElevatedInstallArgs(manager).join(' ')}`;
}

export function linuxVulkanFallbackCommand(
  manager: LinuxPackageManager,
): string {
  return `sudo ${linuxElevatedInstallArgsWith(
    manager,
    LINUX_VULKAN_PACKAGES[manager],
  ).join(' ')}`;
}

// ---------------------------------------------------------------------------
// The "why" text. The modal renders these as the reason blocks under each
// tool and each stage; they live here so the strings a test asserts and the
// strings a user reads cannot drift apart.
// ---------------------------------------------------------------------------

export const TOOL_BLURB: Record<ToolId, string> = {
  cmake:
    'CMake is the build system llama.cpp configures itself with — it inspects ' +
    'your CPU and graphics card and generates the build files for them. ' +
    'Synapse downloads a private copy next to its other downloads; nothing ' +
    'is installed system-wide and no administrator access is needed.',
  compiler:
    'llama.cpp is C++ source code, so compiling it needs a C++ compiler. ' +
    'Unlike the other tools, a compiler installs with the operating system.',
  vulkan:
    'llama.cpp builds its GPU backend from the Vulkan SDK’s headers and ' +
    'library — a graphics driver alone is not enough to compile it. Synapse ' +
    'downloads the official SDK and unpacks it privately next to its other ' +
    'downloads; it changes nothing system-wide and needs no administrator ' +
    'access. (Your graphics driver stays exactly as it is.)',
  cuda:
    'Compiling the CUDA backend needs NVIDIA’s compiler (nvcc) and cuBLAS ' +
    'headers, not just the driver. Synapse assembles them from NVIDIA’s own ' +
    'official component archives into a private folder — the same files the ' +
    'big installer unpacks, without the installer, the administrator prompt ' +
    'or a driver update. Your graphics driver is not touched.',
};

export const COMPILER_BLURB: Record<ToolchainPlatform, string> = {
  win32:
    'Windows has no built-in compiler. Synapse will download Microsoft’s ' +
    'Build Tools and start its installer, which will ask for administrator ' +
    'access. The installer downloads several gigabytes and takes a while — ' +
    'watch its own progress window. If you would rather install it yourself ' +
    '(or already have Visual Studio), install the “Desktop development with ' +
    'C++” workload, then click Check again.',
  darwin:
    'macOS ships a compiler installer in the system itself (the Command Line ' +
    'Tools). Synapse will trigger Apple’s own prompt — a small window will ' +
    'appear asking you to confirm the download. Nothing needs an ' +
    'administrator password.',
  linux:
    'Compiling needs your distribution’s compiler package. Synapse will run ' +
    'your distribution’s package manager once, which will ask for your ' +
    'password once (administrator access). You can run the same command in a ' +
    'terminal yourself, then click Check again.',
};

// ---------------------------------------------------------------------------
// The compile itself: source archive URL, CMake argument lines, and the
// artifact names the install step collects. The command builders are exported
// so the modal can show the exact command line before it runs, and tests can
// pin what the build actually does.
// ---------------------------------------------------------------------------

// Only the three binaries Synapse ever launches. Building just these targets
// skips every example, bench and tool in the repository, which is most of the
// compile work.
export const COMPILE_TARGETS = [
  'llama-server',
  'llama-fit-params',
  'llama-gguf-split',
];

// GitHub builds a source archive for every tag automatically, which is why
// compiling needs no git: nightly tags (bXXXXX) are real git tags, so this URL
// exists for any ref Synapse is pinned to or the user names.
export function sourceArchiveUrl(ref: string): string {
  return `https://github.com/ggml-org/llama.cpp/archive/refs/tags/${ref}.tar.gz`;
}

export interface CompileOptions {
  /** llama.cpp ref to build: the pinned nightly by default. */
  ref: string;
  vulkan: boolean;
  cuda: boolean;
  /** Compile the CUDA flash-attention kernels for every K/V cache quant
   *  type (GGML_CUDA_FA_QUANTS=all): any quantized cache runs natively on
   *  the GPU, at the cost of a much longer compile. */
  cudaFaQuants: boolean;
  /** Build for all NVIDIA GPUs, not just the one in this machine
   *  (GGML_NATIVE=OFF): bigger, slower to build, some kernels are
   *  just-in-time compiled on first run. */
  cudaAllGpus: boolean;
  /** User-edited flag text replacing the generated -D list (everything
   *  after -S/-B). null/undefined = the generated defaults. */
  flagsText?: string | null;
  /** Keep the llama.cpp checkout and its build tree after a successful
   *  install (default false — they dwarf the installed backend; keeping
   *  them makes the next compile of the same ref incremental). */
  keepSource?: boolean;
}

/**
 * Extra GPU flags the user opted into — the llama.cpp-documented knobs worth
 * exposing. Anything else stays reachable through flagsText; this list is
 * what the modal has checkboxes for, so the checkboxes and the command line
 * can never claim different things.
 */
export const GPU_FLAG_CHOICES = [
  {
    id: 'cudaFaQuants' as const,
    flag: '-DGGML_CUDA_FA_QUANTS=all',
    title: 'All cache quantizations on the GPU',
    text:
      'Compile the CUDA attention kernels for every K/V cache quant type, ' +
      'so any quantized cache runs at full GPU speed — the compile takes ' +
      'considerably longer.',
  },
  {
    id: 'cudaAllGpus' as const,
    flag: '-DGGML_NATIVE=OFF',
    title: 'Run on any NVIDIA GPU, not just this one',
    text:
      'Build for all CUDA GPUs instead of only the connected one: the same ' +
      'backend works on other NVIDIA cards, at the cost of a bigger build ' +
      'and some just-in-time compiling on first run.',
  },
];

// The one generator Synapse ever names explicitly: CUDA on Windows. The
// Visual Studio generator compiles .cu files only through NVIDIA's VS
// integration (custom build rules inside the VS instance), which the
// redistributable archives Synapse assembles do not provide — whereas Ninja
// asks nvcc directly, which is also how llama.cpp's own CUDA builds are cut.
export function cmakeGenerator(
  options: CompileOptions,
  platform: ToolchainPlatform,
): string | null {
  return options.cuda && platform === 'win32' ? 'Ninja' : null;
}

// True when the generator fixes the build type at configure time (Ninja,
// Makefiles) rather than naming it at build time (Visual Studio).
export function isSingleConfigGenerator(
  options: CompileOptions,
  platform: ToolchainPlatform,
): boolean {
  return cmakeGenerator(options, platform) !== null || platform !== 'win32';
}

export function defaultConfigureFlags(
  options: CompileOptions,
  platform: ToolchainPlatform,
): string[] {
  const flags = [
    // Synapse only ever launches llama-server with local model paths, so the
    // download-from-Hugging-Face feature curl backs is compiled out — one
    // external dependency the machine does not need to have.
    '-DLLAMA_CURL=OFF',
    // Configure only the part of the tree Synapse builds programs from. This
    // is not merely faster: llama.cpp's tests, examples and unified app each
    // bring their own configure-time requirements (a Python 3 interpreter
    // among them), and a machine that can build llama-server must not be
    // failed by programs it will never compile.
    '-DLLAMA_BUILD_TESTS=OFF',
    '-DLLAMA_BUILD_EXAMPLES=OFF',
    '-DLLAMA_BUILD_APP=OFF',
    '-DLLAMA_BUILD_UI=OFF',
    '-DLLAMA_BUILD_COMMON=ON',
    '-DLLAMA_BUILD_SERVER=ON',
    '-DLLAMA_BUILD_TOOLS=ON',
    '-DGGML_BUILD_TESTS=OFF',
    '-DGGML_BUILD_EXAMPLES=OFF',
    // ccache only exists on Linux/mac and only prints a warning when absent;
    // off keeps the log clean on every platform.
    '-DGGML_CCACHE=OFF',
  ];
  // Single-config generators (Unix Makefiles on mac/linux, and Ninja on the
  // CUDA path) pick the build type at configure time. The Windows Visual
  // Studio generator is multi-config and names it at build time instead
  // (see cmakeBuildArgs).
  if (isSingleConfigGenerator(options, platform)) {
    flags.push('-DCMAKE_BUILD_TYPE=Release');
  }
  // macOS uses Metal by default and needs no flag; Vulkan/CUDA are skipped
  // there even if the option arrives set, so a stray flag cannot slip into
  // the command line (the modal hides the checkboxes, this keeps the promise).
  if (options.vulkan && platform !== 'darwin') flags.push('-DGGML_VULKAN=ON');
  if (options.cuda && platform !== 'darwin') flags.push('-DGGML_CUDA=ON');
  if (options.cuda && options.cudaFaQuants) {
    flags.push('-DGGML_CUDA_FA_QUANTS=all');
  }
  if (options.cuda && options.cudaAllGpus) flags.push('-DGGML_NATIVE=OFF');
  return flags;
}

// Turn one line of user-edited flags into argv. Quoted runs of text stay one
// argument; the -S/-B/-G switches are refused because those are exactly the
// parts Synapse manages (folder layout and generator) — editing them would
// desync the command from the build/install stages that follow it.
export function parseFlagText(text: string): string[] {
  const raw = text.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const tokens = raw.map((token) =>
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
      ? token.slice(1, -1)
      : token,
  );
  const fixed = tokens.find(
    (token) => token === '-S' || token === '-B' || token === '-G',
  );
  if (fixed) {
    throw new Error(
      `${fixed} is managed by Synapse (the source folder, build folder and ` +
        'generator follow automatically). Remove it and keep just the -D ' +
        'options you changed.',
    );
  }
  return tokens;
}

export interface ToolkitPaths {
  /** Vulkan SDK root (has Include/ and Lib/ or include/ and lib/). */
  vulkanRoot?: string;
  /** CUDA toolkit root (has bin/nvcc). */
  cudaRoot?: string;
  /** ninja executable, when the generator is Ninja and Synapse installed it. */
  makeProgram?: string;
}

// The cache variables that point cmake at the toolkits Synapse installed
// itself: a system-installed SDK is found by FindVulkan's own hints, but a
// private copy under the tools folder has no registry key or environment
// variable behind it, so the paths are named explicitly.
export function toolkitCacheArgs(
  toolkits: ToolkitPaths,
  platform: ToolchainPlatform,
): string[] {
  const args: string[] = [];
  if (toolkits.vulkanRoot) {
    const root = toolkits.vulkanRoot.replace(/[\\/]+$/, '');
    if (platform === 'win32') {
      args.push(
        `-DVulkan_INCLUDE_DIR=${root}/Include`,
        `-DVulkan_LIBRARY=${root}/Lib/vulkan-1.lib`,
      );
    } else {
      args.push(
        `-DVulkan_INCLUDE_DIR=${root}/include`,
        `-DVulkan_LIBRARY=${root}/lib/libvulkan.so`,
      );
    }
  }
  if (toolkits.cudaRoot) {
    const root = toolkits.cudaRoot.replace(/[\\/]+$/, '');
    const exe = platform === 'win32' ? 'nvcc.exe' : 'nvcc';
    args.push(`-DCMAKE_CUDA_COMPILER=${root}/bin/${exe}`);
  }
  // A managed ninja lives in the tools folder, which is not on anyone's
  // PATH, so name it outright; a system ninja needs no naming.
  if (toolkits.makeProgram) {
    args.push(
      `-DCMAKE_MAKE_PROGRAM=${toolkits.makeProgram.replace(/\\/g, '/')}`,
    );
  }
  return args;
}

export function cmakeConfigureArgs(
  options: CompileOptions,
  paths: { sourceDir: string; buildDir: string },
  platform: ToolchainPlatform,
  toolkits: ToolkitPaths = {},
): string[] {
  const args = ['-S', paths.sourceDir, '-B', paths.buildDir];
  // Only the CUDA path names a generator (see cmakeGenerator); otherwise the
  // machine's own default is the one whose tools the toolchain step
  // guarantees — Ninja would otherwise be a fourth download for everyone.
  const generator = cmakeGenerator(options, platform);
  if (generator) args.push('-G', generator);
  const flags =
    options.flagsText != null
      ? parseFlagText(options.flagsText)
      : defaultConfigureFlags(options, platform);
  args.push(...flags, ...toolkitCacheArgs(toolkits, platform));
  return args;
}

export function cmakeBuildArgs(
  paths: { buildDir: string },
  platform: ToolchainPlatform,
  jobs: number,
  options?: CompileOptions,
): string[] {
  const args = ['--build', paths.buildDir];
  // Windows builds with Visual Studio's multi-config generator, where the
  // configuration must be named at build time. Single-config generators
  // (mac/linux Makefiles, and Ninja on the CUDA path) took it at configure
  // time instead and warn about this flag. When options are not supplied,
  // the classic Windows assumption (VS generator) stands.
  const singleConfig = options
    ? isSingleConfigGenerator(options, platform)
    : platform !== 'win32';
  if (!singleConfig) args.push('--config', 'Release');
  args.push('--parallel', String(Math.max(1, jobs)));
  args.push('--target', ...COMPILE_TARGETS);
  return args;
}

// Folder the compiled backend is installed under, e.g. `source-b13368`. Not a
// llama.cpp release target, so it never collides with a downloadable one, and
// the marker inside it makes it a normal Synapse-installable backend.
export function compiledFolderName(ref: string): string {
  return `source-${ref}`;
}

// Compiling the same ref again must not overwrite the first build, so the
// installer takes the next free slot beside it: source-b13368, then
// source-b13368-2, -3, … This reads that slot back: `#2` for the second
// build of a ref, null for the plain first one.
export function compiledFolderSuffix(
  ref: string,
  folder: string,
): string | null {
  const base = compiledFolderName(ref);
  if (folder === base) return null;
  const match = new RegExp(`^${base}-(\\d+)$`).exec(folder);
  return match ? `#${match[1]}` : null;
}

// The free slot itself, given a way to ask whether a folder is taken. The
// caller supplies the question so this stays a pure, testable rule.
export function nextCompiledFolder(
  ref: string,
  exists: (folder: string) => boolean,
): string {
  const base = compiledFolderName(ref);
  let folder = base;
  for (let slot = 2; exists(folder); slot += 1) {
    folder = `${base}-${slot}`;
  }
  return folder;
}

/**
 * Default display name for a compiled backend, e.g. `llama.cpp b13368
 * (CUDA + Vulkan)`. The GPU backends actually built in are part of the name,
 * so two builds of the same ref are as tellable apart in the backend picker
 * as the downloaded targets are. On Apple silicon the Metal backend builds
 * whenever the system compiler runs, so that is what gets named there;
 * everything else with no GPU row checked is honestly a CPU build.
 */
export function compiledBackendName(
  ref: string,
  options: { vulkan: boolean; cuda: boolean },
  platform: ToolchainPlatform = 'win32',
): string {
  const gpus =
    platform === 'darwin'
      ? ['Metal']
      : [options.cuda ? 'CUDA' : null, options.vulkan ? 'Vulkan' : null].filter(
          (part): part is string => !!part,
        );
  return `llama.cpp ${ref} (${gpus.length > 0 ? gpus.join(' + ') : 'CPU'})`;
}

/**
 * The generated label a compiled install starts with — the same name, plus
 * the folder slot when this ref was compiled more than once, so a second
 * CUDA build reads `llama.cpp b13368 (CUDA) #2` instead of duplicating the
 * first one in the picker.
 */
export function compiledBackendLabel(
  ref: string,
  options: { vulkan: boolean; cuda: boolean },
  platform?: ToolchainPlatform,
  folder?: string,
): string {
  const base = compiledBackendName(ref, options, platform ?? 'win32');
  const suffix = folder ? compiledFolderSuffix(ref, folder) : null;
  return suffix ? `${base} ${suffix}` : base;
}
