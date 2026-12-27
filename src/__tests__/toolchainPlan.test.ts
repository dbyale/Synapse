/** @jest-environment node */

// The from-source compile plan: pinned tool downloads, version parsers, the
// distro→package-manager mapping, and the exact cmake command lines. These are
// the decisions the Developer ▸ Compile llama.cpp modal acts on; the main-
// process runner (main/toolchain.ts) executes them, so pinning them here is
// what keeps "what the user was promised" equal to "what actually ran".
import {
  CUDA_RUNTIME_DLL_PREFIXES,
  CUDA_VERSION,
  CMAKE_VERSION,
  COMPILE_TARGETS,
  GPU_FLAG_CHOICES,
  MIN_CMAKE,
  NINJA_VERSION,
  TOOL_BLURB,
  VULKAN_SDK_INSTALL_MB,
  VULKAN_SDK_SHA256,
  VULKAN_SDK_URL,
  VULKAN_SDK_VERSION,
  cmakeAssetFor,
  cmakeBuildArgs,
  cmakeConfigureArgs,
  cmakeDownloadUrl,
  cmakeGenerator,
  compiledBackendLabel,
  compiledBackendName,
  compiledFolderName,
  compiledFolderSuffix,
  nextCompiledFolder,
  cudaDownloadUrl,
  cudaPackagesFor,
  defaultConfigureFlags,
  linuxElevatedInstallArgs,
  linuxFallbackCommand,
  linuxPackageManagerFor,
  linuxVulkanFallbackCommand,
  ninjaAssetFor,
  ninjaDownloadUrl,
  parseCmakeVersion,
  parseCompilerVersion,
  parseFlagText,
  parseNvccVersion,
  parseSemver,
  parseVswherePaths,
  semverAtLeast,
  sourceArchiveUrl,
  toolkitCacheArgs,
  vulkanInstallArgs,
  VS_BUILD_TOOLS_ARGS,
} from '../shared/toolchain';

describe('pinned cmake archives', () => {
  it('covers every platform Synapse runs on, with a checksum', () => {
    const targets = [
      ['win32', 'x64'],
      ['win32', 'arm64'],
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'x64'],
      ['linux', 'arm64'],
    ] as const;
    targets.forEach(([platform, arch]) => {
      const asset = cmakeAssetFor(platform, arch);
      expect(asset).not.toBeNull();
      expect(asset!.file).toContain(CMAKE_VERSION);
      expect(asset!.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(cmakeDownloadUrl(asset!)).toContain(
        `github.com/Kitware/CMake/releases/download/v${CMAKE_VERSION}/`,
      );
    });
  });

  it('picks zip on Windows and tar.gz elsewhere', () => {
    expect(cmakeAssetFor('win32', 'x64')!.kind).toBe('zip');
    expect(cmakeAssetFor('darwin', 'arm64')!.kind).toBe('tar.gz');
    expect(cmakeAssetFor('linux', 'x64')!.kind).toBe('tar.gz');
  });

  it('names where the binary sits inside each archive layout', () => {
    expect(cmakeAssetFor('win32', 'x64')!.binPath).toBe('bin/cmake.exe');
    expect(cmakeAssetFor('darwin', 'x64')!.binPath).toContain('CMake.app');
    expect(cmakeAssetFor('linux', 'x64')!.binPath).toBe('bin/cmake');
  });
});

describe('VS Build Tools bootstrapper', () => {
  it('installs the C++ workload with a visible progress window', () => {
    expect(VS_BUILD_TOOLS_ARGS).toContain('--add');
    expect(VS_BUILD_TOOLS_ARGS).toContain(
      'Microsoft.VisualStudio.Workload.VCTools',
    );
    // Passive (not silent): gigabyte-scale download, the user must see progress.
    expect(VS_BUILD_TOOLS_ARGS).toContain('--passive');
    // Never surprise-reboot a machine mid-compile.
    expect(VS_BUILD_TOOLS_ARGS).toContain('--norestart');
    // The installer is waited on so the modal row tracks the real install.
    expect(VS_BUILD_TOOLS_ARGS).toContain('--wait');
  });
});

describe('version parsers', () => {
  it('reads cmake --version output', () => {
    expect(parseCmakeVersion('cmake version 4.5.2\n\n')).toEqual({
      major: 4,
      minor: 5,
      patch: 2,
    });
    expect(parseCmakeVersion('cmake version 3.22.1\nCMake suite')).toEqual({
      major: 3,
      minor: 22,
      patch: 1,
    });
    expect(parseCmakeVersion('something else entirely')).toBeNull();
  });

  it('rejects cmake older than llama.cpp can configure with', () => {
    expect(semverAtLeast({ major: 3, minor: 14, patch: 0 }, MIN_CMAKE)).toBe(
      true,
    );
    expect(semverAtLeast({ major: 3, minor: 13, patch: 9 }, MIN_CMAKE)).toBe(
      false,
    );
    expect(semverAtLeast({ major: 4, minor: 0, patch: 0 }, MIN_CMAKE)).toBe(
      true,
    );
  });

  it('reads gcc, clang and Apple clang version banners', () => {
    expect(
      parseCompilerVersion('gcc (Ubuntu 13.2.0-13ubuntu1) 13.2.0\n'),
    ).toEqual({ major: 13, minor: 2, patch: 0 });
    expect(
      parseCompilerVersion('Apple clang version 16.0.0 (clang-1600.0.26.6)\n'),
    ).toEqual({ major: 16, minor: 0, patch: 0 });
    expect(
      parseCompilerVersion('clang version 18.1.8 (Fedora 18.1.8-3.fc40)\n'),
    ).toEqual({ major: 18, minor: 1, patch: 8 });
    expect(parseCompilerVersion('gcc (GCC) 14.2.0\n')).toEqual({
      major: 14,
      minor: 2,
      patch: 0,
    });
    expect(parseCompilerVersion('not a compiler')).toBeNull();
  });

  it('reduces vswhere output to installation paths', () => {
    expect(
      parseVswherePaths(
        'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\r\n\r\n',
      ),
    ).toEqual([
      'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools',
    ]);
    expect(parseVswherePaths('')).toEqual([]);
  });
});

describe('linux distro → package manager', () => {
  const osRelease = (id: string, idLike?: string): string =>
    `NAME=x\nID="${id}"${idLike ? `\nID_LIKE="${idLike}"` : ''}\n`;

  it('maps the four families it installs through', () => {
    expect(linuxPackageManagerFor(osRelease('ubuntu'))).toBe('apt');
    expect(
      linuxPackageManagerFor(osRelease('linuxmint', 'debian ubuntu')),
    ).toBe('apt');
    expect(linuxPackageManagerFor(osRelease('fedora'))).toBe('dnf');
    expect(linuxPackageManagerFor(osRelease('rocky', 'rhel centos'))).toBe(
      'dnf',
    );
    expect(linuxPackageManagerFor(osRelease('arch'))).toBe('pacman');
    expect(linuxPackageManagerFor(osRelease('tumbleweed'))).toBe('zypper');
  });

  it('refuses to guess for unknown distros', () => {
    expect(linuxPackageManagerFor(osRelease('riscos'))).toBeNull();
    expect(linuxPackageManagerFor('')).toBeNull();
  });

  it('runs non-interactive so no TUI prompt can hang the elevated call', () => {
    expect(linuxElevatedInstallArgs('apt')).toEqual([
      'apt-get',
      '-y',
      'install',
      'build-essential',
      'cmake',
    ]);
    expect(linuxElevatedInstallArgs('dnf')).toContain('-y');
    expect(linuxElevatedInstallArgs('pacman')).toContain('--noconfirm');
    expect(linuxElevatedInstallArgs('zypper')).toContain('--non-interactive');
  });

  it('shows the same command as sudo in the manual fallback', () => {
    expect(linuxFallbackCommand('apt')).toBe(
      'sudo apt-get -y install build-essential cmake',
    );
    expect(linuxFallbackCommand('dnf')).toContain('gcc-c++');
  });
});

describe('compile command lines', () => {
  const paths = {
    sourceDir: '/backends/.source-build/src-b13368',
    buildDir: '/backends/.source-build/build-b13368',
  };

  it('builds only the three binaries Synapse launches', () => {
    expect(COMPILE_TARGETS).toEqual([
      'llama-server',
      'llama-fit-params',
      'llama-gguf-split',
    ]);
  });

  it('configures with curl off and Vulkan/CUDA opt-in', () => {
    const args = cmakeConfigureArgs(
      {
        ref: 'b13368',
        vulkan: true,
        cuda: false,
        cudaFaQuants: false,
        cudaAllGpus: false,
      },
      paths,
      'win32',
    );
    expect(args).toEqual(
      expect.arrayContaining([
        '-S',
        paths.sourceDir,
        '-B',
        paths.buildDir,
        '-DLLAMA_CURL=OFF',
        '-DGGML_VULKAN=ON',
      ]),
    );
    expect(args).not.toContain('-DGGML_CUDA=ON');
    // Multi-config generator on Windows: build type belongs to the build step.
    expect(args).not.toContain('-DCMAKE_BUILD_TYPE=Release');
  });

  it('names the build type at configure time for single-config generators', () => {
    const linux = cmakeConfigureArgs(
      {
        ref: 'b13368',
        vulkan: false,
        cuda: false,
        cudaFaQuants: false,
        cudaAllGpus: false,
      },
      paths,
      'linux',
    );
    expect(linux).toContain('-DCMAKE_BUILD_TYPE=Release');
    expect(linux).not.toContain('-DGGML_VULKAN=ON');

    // macOS: Metal builds by default, no GPU flag at all.
    const mac = cmakeConfigureArgs(
      {
        ref: 'b13368',
        vulkan: true,
        cuda: true,
        cudaFaQuants: true,
        cudaAllGpus: true,
      },
      paths,
      'darwin',
    );
    expect(mac).not.toContain('-DGGML_VULKAN=ON');
    // The modal hides CUDA on macOS too; even a stray option cannot make a
    // CUDA configure command there.
    expect(mac).not.toContain('-DGGML_CUDA=ON');
    expect(mac).not.toContain('-G');
  });

  it('configures only the tree Synapse builds programs from', () => {
    // The real-machine lesson: llama.cpp's tests/examples/app add their own
    // configure-time requirements (a Python 3 interpreter among them) and
    // fail the configure even on machines perfectly able to build
    // llama-server. The command must never ask for them.
    const args = cmakeConfigureArgs(
      {
        ref: 'b13368',
        vulkan: true,
        cuda: false,
        cudaFaQuants: false,
        cudaAllGpus: false,
      },
      paths,
      'win32',
    );
    expect(args).toEqual(
      expect.arrayContaining([
        '-DLLAMA_BUILD_TESTS=OFF',
        '-DLLAMA_BUILD_EXAMPLES=OFF',
        '-DLLAMA_BUILD_APP=OFF',
        '-DLLAMA_BUILD_UI=OFF',
        '-DLLAMA_BUILD_COMMON=ON',
        '-DLLAMA_BUILD_SERVER=ON',
        '-DLLAMA_BUILD_TOOLS=ON',
        '-DGGML_BUILD_TESTS=OFF',
        '-DGGML_BUILD_EXAMPLES=OFF',
        '-DGGML_CCACHE=OFF',
      ]),
    );
    // CPU/Vulkan-only builds keep the machine's default generator (Visual
    // Studio on Windows, Unix Makefiles elsewhere) — the toolchain step
    // guarantees it, and naming Ninja would make it a fourth download.
    expect(args).not.toContain('-G');
    expect(args).not.toContain('-A');
  });

  it('switches to Ninja for CUDA on Windows', () => {
    // The VS generator compiles .cu only through NVIDIA's VS integration,
    // which the redistributable toolkit Synapse assembles does not ship;
    // Ninja drives nvcc directly, like llama.cpp's own CUDA releases.
    const cuda = {
      ref: 'b13368',
      vulkan: false,
      cuda: true,
      cudaFaQuants: false,
      cudaAllGpus: false,
    };
    expect(cmakeGenerator(cuda, 'win32')).toBe('Ninja');
    const args = cmakeConfigureArgs(cuda, paths, 'win32');
    expect(args).toEqual(expect.arrayContaining(['-G', 'Ninja']));
    // Ninja is single-config, so the build type moves to configure time and
    // the build step must not repeat it.
    expect(args).toContain('-DCMAKE_BUILD_TYPE=Release');
    expect(
      cmakeBuildArgs({ buildDir: paths.buildDir }, 'win32', 8, cuda),
    ).not.toContain('--config');
    // Linux CUDA keeps the default generator (Makefiles know nvcc fine).
    expect(cmakeGenerator(cuda, 'linux')).toBeNull();
  });

  it('adds the documented CUDA option flags when chosen', () => {
    const base = {
      ref: 'b13368',
      vulkan: false,
      cuda: true,
      cudaFaQuants: false,
      cudaAllGpus: false,
    };
    expect(
      cmakeConfigureArgs({ ...base, cudaFaQuants: true }, paths, 'win32'),
    ).toContain('-DGGML_CUDA_FA_QUANTS=all');
    expect(
      cmakeConfigureArgs({ ...base, cudaAllGpus: true }, paths, 'win32'),
    ).toContain('-DGGML_NATIVE=OFF');
    // Without CUDA checked the flags cannot appear, whatever the sub-boxes
    // claim — the checkboxes hide together, this keeps the promise.
    expect(
      defaultConfigureFlags(
        { ...base, cuda: false, cudaFaQuants: true, cudaAllGpus: true },
        'win32',
      ),
    ).not.toContain('-DGGML_CUDA_FA_QUANTS=all');
    // The checkbox ids and flags here are the same ones the modal renders,
    // so the UI can never promise a flag the command line lacks.
    expect(GPU_FLAG_CHOICES.map((choice) => choice.flag).sort()).toEqual([
      '-DGGML_CUDA_FA_QUANTS=all',
      '-DGGML_NATIVE=OFF',
    ]);
  });

  it('points cmake at Synapse-installed toolkits by path', () => {
    // A private SDK has no registry key or env var behind it; FindVulkan
    // and FindCUDAToolkit only guess system locations without these.
    const args = toolkitCacheArgs(
      {
        vulkanRoot: 'C:\\tools\\VulkanSDK-1.4.370.0',
        cudaRoot: 'C:\\tools\\cuda-13.5.1',
        makeProgram: 'C:\\tools\\ninja-1.13.2\\ninja.exe',
      },
      'win32',
    );
    expect(args).toEqual([
      '-DVulkan_INCLUDE_DIR=C:\\tools\\VulkanSDK-1.4.370.0/Include',
      '-DVulkan_LIBRARY=C:\\tools\\VulkanSDK-1.4.370.0/Lib/vulkan-1.lib',
      '-DCMAKE_CUDA_COMPILER=C:\\tools\\cuda-13.5.1/bin/nvcc.exe',
      '-DCMAKE_MAKE_PROGRAM=C:/tools/ninja-1.13.2/ninja.exe',
    ]);
    // And they ride along in the real configure command.
    const full = cmakeConfigureArgs(
      {
        ref: 'b13368',
        vulkan: true,
        cuda: true,
        cudaFaQuants: false,
        cudaAllGpus: false,
      },
      paths,
      'win32',
      { cudaRoot: '/opt/cuda' },
    );
    expect(full).toContain('-DCMAKE_CUDA_COMPILER=/opt/cuda/bin/nvcc.exe');
  });

  it('lets the user edit the flags but never the folders or generator', () => {
    const opts = {
      ref: 'b13368',
      vulkan: false,
      cuda: false,
      cudaFaQuants: false,
      cudaAllGpus: false,
      flagsText: '-DLLAMA_CURL=OFF -DGGML_OPENMP=OFF "-Dmy flag=one two"',
    };
    const args = cmakeConfigureArgs(opts, paths, 'win32');
    expect(args.slice(0, 4)).toEqual([
      '-S',
      paths.sourceDir,
      '-B',
      paths.buildDir,
    ]);
    expect(args).toEqual(
      expect.arrayContaining([
        '-DLLAMA_CURL=OFF',
        '-DGGML_OPENMP=OFF',
        '-Dmy flag=one two',
      ]),
    );
    expect(args).not.toContain('-DLLAMA_BUILD_TESTS=OFF');
    expect(parseFlagText('-DA=1 "-Dquoted arg=a b"')).toEqual([
      '-DA=1',
      '-Dquoted arg=a b',
    ]);
    // -S, -B and -G are Synapse-managed: editing them desyncs the build and
    // install stages that follow the command.
    ['-S', '-B', '-G'].forEach((switchName) => {
      expect(() => parseFlagText(`-DFOO=ON ${switchName} other`)).toThrow(
        /managed by Synapse/,
      );
    });
  });

  it('builds Windows with --config Release and names every target', () => {
    const args = cmakeBuildArgs({ buildDir: paths.buildDir }, 'win32', 12);
    expect(args).toEqual([
      '--build',
      paths.buildDir,
      '--config',
      'Release',
      '--parallel',
      '12',
      '--target',
      ...COMPILE_TARGETS,
    ]);
    // A single-core box still gets a legal --parallel.
    expect(cmakeBuildArgs({ buildDir: paths.buildDir }, 'linux', 0)).toContain(
      '1',
    );
  });

  it('fetches the source by tag without git', () => {
    expect(sourceArchiveUrl('b13368')).toBe(
      'https://github.com/ggml-org/llama.cpp/archive/refs/tags/b13368.tar.gz',
    );
  });

  it('installs compiled backends in a source-prefixed folder', () => {
    expect(compiledFolderName('b13368')).toBe('source-b13368');
    // Never collides with a downloadable release target.
    expect(compiledFolderName('b13368')).not.toMatch(/^llama-b\d+-bin-/);
  });

  it('names a compiled backend after the GPUs actually built into it', () => {
    expect(compiledBackendName('b13368', { vulkan: true, cuda: true })).toBe(
      'llama.cpp b13368 (CUDA + Vulkan)',
    );
    expect(compiledBackendName('b13368', { vulkan: false, cuda: true })).toBe(
      'llama.cpp b13368 (CUDA)',
    );
    expect(compiledBackendName('b13368', { vulkan: true, cuda: false })).toBe(
      'llama.cpp b13368 (Vulkan)',
    );
    expect(compiledBackendName('b13368', { vulkan: false, cuda: false })).toBe(
      'llama.cpp b13368 (CPU)',
    );
    // Metal always builds with Apple's compiler, whatever the (hidden)
    // checkboxes say.
    expect(
      compiledBackendName('b13368', { vulkan: false, cuda: false }, 'darwin'),
    ).toBe('llama.cpp b13368 (Metal)');
  });

  it('installs a recompiled ref beside the first build, never over it', () => {
    // The first compile of a ref takes source-<ref>; the ones after it fill
    // the next free slot so both builds stay selectable and deletable.
    const taken = new Set<string>();
    const first = nextCompiledFolder('b13368', (f) => taken.has(f));
    expect(first).toBe('source-b13368');
    taken.add(first);
    const second = nextCompiledFolder('b13368', (f) => taken.has(f));
    expect(second).toBe('source-b13368-2');
    taken.add(second);
    expect(nextCompiledFolder('b13368', (f) => taken.has(f))).toBe(
      'source-b13368-3',
    );
    // A different ref is unaffected by this ref's slots.
    expect(nextCompiledFolder('b14000', (f) => taken.has(f))).toBe(
      'source-b14000',
    );
  });

  it('carries the folder slot in the generated name so builds differ', () => {
    expect(
      compiledBackendLabel('b13368', { vulkan: false, cuda: true }, 'win32'),
    ).toBe('llama.cpp b13368 (CUDA)');
    expect(
      compiledBackendLabel(
        'b13368',
        { vulkan: false, cuda: true },
        'win32',
        'source-b13368',
      ),
    ).toBe('llama.cpp b13368 (CUDA)');
    expect(
      compiledBackendLabel(
        'b13368',
        { vulkan: false, cuda: true },
        'win32',
        'source-b13368-2',
      ),
    ).toBe('llama.cpp b13368 (CUDA) #2');
    expect(compiledFolderSuffix('b13368', 'source-b13368-2')).toBe('#2');
    expect(compiledFolderSuffix('b13368', 'source-b13368')).toBeNull();
  });
});

describe('managed GPU toolkits', () => {
  it('pins the Vulkan SDK installer with a checksum and unattended args', () => {
    expect(VULKAN_SDK_URL).toBe(
      'https://sdk.lunarg.com/sdk/download/1.4.370.0/windows/' +
        'vulkansdk-windows-X64-1.4.370.0.exe',
    );
    expect(VULKAN_SDK_VERSION).toBe('1.4.370.0');
    expect(VULKAN_SDK_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(VULKAN_SDK_INSTALL_MB).toBeGreaterThan(512);
    // Qt Installer Framework unattended mode; copy_only keeps it out of the
    // registry, layers and system PATH — which is what makes it elevatable-
    // free inside Synapse's tools folder.
    expect(vulkanInstallArgs('C:\\tools\\vulkan')).toEqual([
      '--root',
      'C:\\tools\\vulkan',
      '--accept-licenses',
      '--default-answer',
      '--confirm-command',
      'install',
      'copy_only=1',
    ]);
  });

  it('pins CUDA as NVIDIA redist archives with NVIDIA’s own checksums', () => {
    expect(CUDA_VERSION).toBe('13.5.1');
    const packages = cudaPackagesFor('win32', 'x64');
    const names = packages.map((pkg) => pkg.name);
    // nvcc alone cannot compile: the compiler needs crt/cccl headers and
    // cuobjdump/nvprune helpers, ggml-cuda links cuBLAS, and ggml-cuda.cu
    // includes nvml.h (from the nvml dev package) for GPU telemetry.
    expect(names.sort()).toEqual([
      'cccl',
      'crt',
      'cublas',
      'cudart',
      'cuobjdump',
      'nvcc',
      'nvml',
      'nvprune',
      'nvvm',
    ]);
    packages.forEach((pkg) => {
      expect(pkg.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(cudaDownloadUrl(pkg)).toContain(
        'developer.download.nvidia.com/compute/cuda/redist/',
      );
    });
    expect(cudaPackagesFor('darwin', 'arm64')).toEqual([]);
  });

  it('pins ninja (the CUDA generator) per Windows arch', () => {
    const x64 = ninjaAssetFor('win32', 'x64');
    expect(x64!.file).toBe('ninja-win.zip');
    expect(x64!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ninjaDownloadUrl(x64!)).toContain(
      `github.com/ninja-build/ninja/releases/download/v${NINJA_VERSION}/`,
    );
    expect(ninjaAssetFor('win32', 'arm64')).not.toBeNull();
    // Ninja is only ever needed on the CUDA path; other platforms' default
    // generators cover them without another download.
    expect(ninjaAssetFor('linux', 'x64')).toBeNull();
  });

  it('knows the CUDA runtime DLLs a compiled backend needs beside it', () => {
    // ggml-cuda links these dynamically; llama.cpp's official CUDA zips
    // bundle the same names next to llama-server.exe.
    expect(CUDA_RUNTIME_DLL_PREFIXES).toEqual([
      'cudart64_',
      'cublas64_',
      'cublasLt64_',
    ]);
  });

  it('reads nvcc --version banners', () => {
    expect(
      parseNvccVersion(
        'Cuda compilation tools, release 13.5, V13.5.79\nBuild cuda_13.5.r13.5\n',
      ),
    ).toEqual({ major: 13, minor: 5, patch: 79 });
    expect(parseNvccVersion('release 12.4, V12.4.99')).toEqual({
      major: 12,
      minor: 4,
      patch: 99,
    });
    expect(parseNvccVersion('not a cuda compiler')).toBeNull();
  });

  it('installs the one Vulkan dev package on Linux, not the 1 GB SDK', () => {
    expect(linuxVulkanFallbackCommand('apt')).toBe(
      'sudo apt-get -y install libvulkan-dev',
    );
  });

  it('promises the toolkit downloads in the blurbs the rows show', () => {
    // The rows' honesty contract: no blurb may tell the user to go install
    // something elsewhere, because Synapse does it.
    expect(TOOL_BLURB.vulkan).toMatch(/downloads/i);
    expect(TOOL_BLURB.vulkan).not.toMatch(/install it yourself/i);
    expect(TOOL_BLURB.cuda).toMatch(/archives/i);
    expect(TOOL_BLURB.cuda).not.toMatch(/install it yourself/i);
  });
});

describe('semver parsing edge cases', () => {
  it('accepts two-part versions as .0 patches', () => {
    expect(parseSemver('4.5')).toEqual({ major: 4, minor: 5, patch: 0 });
    expect(parseSemver('vswhere? no digits')).toBeNull();
  });
});
