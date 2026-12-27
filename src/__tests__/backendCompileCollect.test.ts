/** @jest-environment node */

// The install half of the from-source compile: collecting the three binaries
// Synapse launches plus the shared libraries they need loaded from the cmake
// build tree, and the after-the-fact housekeeping of the installed folder —
// renaming its label in both places it is kept, and resetting a finished
// run. backendCompile imports the settings store and electron app paths
// (via binaryDownloads), so both are replaced the same way the
// binaryExtraction suite does it; the functions themselves only touch fs
// and the mocked settings.
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  cleanupCompileScratch,
  collectCompiledArtifacts,
  compileFolderFromName,
  renameBackendFolder,
  renameBackendLabel,
  resetCompile,
} from '../main/backendCompile';
import { readBackendMarker, writeBackendMarker } from '../main/backendVersions';

jest.mock('electron', () => {
  const fsp = require('fs');
  const osm = require('os');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-compile-app-'));
  return {
    app: {
      getPath: () => dir,
      getAppPath: () => pth.join(__dirname, '../..'),
      getName: () => 'Synapse',
      getVersion: () => '1.0.0-test',
      isPackaged: false,
    },
    BrowserWindow: { getAllWindows: () => [] },
  };
});

// Mutable so the rename test can watch both copies of the label move.
let mockSettings: any = {
  modelsDirectory: '',
  backendDirectory: '',
  customBinaryPaths: [],
  backendDownloads: [],
  selectedBackend: 'Default',
};
let savedSettings: any[] = [];

jest.mock('../main/settings', () => ({
  loadSettings: () => mockSettings,
  saveSettings: (settings: any) => {
    savedSettings.push(settings);
  },
  getModelsDirectory: () => '',
}));

function touch(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), 'x');
}

describe('collectCompiledArtifacts', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-collect-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('copies the three tools and their dynamic libraries from build/bin', () => {
    const bin = path.join(root, 'bin');
    touch(bin, 'llama-server');
    touch(bin, 'llama-fit-params');
    touch(bin, 'llama-gguf-split');
    touch(bin, 'libggml.so');
    touch(bin, 'libggml-base.so.0');
    // Not collected: examples, benches, and other build output.
    touch(bin, 'llama-bench');
    touch(bin, 'server.cpp.o');

    const stage = path.join(root, 'stage');
    const copied = collectCompiledArtifacts(root, stage, 'linux');
    expect(copied.sort()).toEqual([
      'libggml-base.so.0',
      'libggml.so',
      'llama-fit-params',
      'llama-gguf-split',
      'llama-server',
    ]);
    copied.forEach((name) =>
      expect(fs.existsSync(path.join(stage, name))).toBe(true),
    );
    expect(fs.existsSync(path.join(stage, 'llama-bench'))).toBe(false);
  });

  it('prefers build/bin/Release on the Windows multi-config layout', () => {
    const release = path.join(root, 'bin', 'Release');
    touch(release, 'llama-server.exe');
    touch(release, 'llama-fit-params.exe');
    touch(release, 'llama-gguf-split.exe');
    touch(release, 'ggml.dll');
    // A stale non-Release folder must not supply the trio.
    touch(path.join(root, 'bin'), 'llama-server');

    const stage = path.join(root, 'stage');
    const copied = collectCompiledArtifacts(root, stage, 'win32');
    expect(copied.sort()).toEqual([
      'ggml.dll',
      'llama-fit-params.exe',
      'llama-gguf-split.exe',
      'llama-server.exe',
    ]);
    expect(fs.existsSync(path.join(stage, 'llama-server'))).toBe(false);
  });

  it('ships the CUDA runtime DLLs beside a CUDA build', () => {
    // ggml-cuda.dll only saw import libs at link time; the real cudart and
    // cuBLAS DLLs must ride in the backend folder or it dies at launch.
    const release = path.join(root, 'bin', 'Release');
    touch(release, 'llama-server.exe');
    touch(release, 'llama-fit-params.exe');
    touch(release, 'llama-gguf-split.exe');
    touch(release, 'ggml-cuda.dll');
    const cudaBin = path.join(root, 'cuda-bin');
    touch(cudaBin, 'nvcc.exe'); // a compiler tool, not a runtime library
    const cudaBinX64 = path.join(cudaBin, 'x64'); // NVIDIA's redist layout
    touch(cudaBinX64, 'cudart64_13.dll');
    touch(cudaBinX64, 'cublas64_13.dll');
    touch(cudaBinX64, 'cublasLt64_13.dll');
    touch(cudaBinX64, 'cublas64_13.lib');

    const stage = path.join(root, 'stage');
    const copied = collectCompiledArtifacts(root, stage, 'win32', [
      cudaBin,
      cudaBinX64,
    ]);
    expect(copied.sort()).toEqual([
      'cublas64_13.dll',
      'cublasLt64_13.dll',
      'cudart64_13.dll',
      'ggml-cuda.dll',
      'llama-fit-params.exe',
      'llama-gguf-split.exe',
      'llama-server.exe',
    ]);
    expect(fs.existsSync(path.join(stage, 'nvcc.exe'))).toBe(false);
    expect(fs.existsSync(path.join(stage, 'cublas64_13.lib'))).toBe(false);
  });

  it('fails loudly when a required binary is missing', () => {
    const bin = path.join(root, 'bin');
    touch(bin, 'llama-server');
    expect(() =>
      collectCompiledArtifacts(root, path.join(root, 'stage'), 'linux'),
    ).toThrow(/llama-fit-params, llama-gguf-split/);
  });

  it('throws when nothing was built at all', () => {
    expect(() =>
      collectCompiledArtifacts(root, path.join(root, 'stage'), 'linux'),
    ).toThrow(/did not produce/);
  });
});

describe('scratch cleanup after a successful compile', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-scratch-'));
    ['src-b13368', 'build-b13368', 'src-b9999', 'build-b9999'].forEach((dir) =>
      fs.mkdirSync(path.join(root, dir), { recursive: true }),
    );
    fs.writeFileSync(
      path.join(root, 'src-b13368', 'llama.cpp'),
      'still here until removed',
    );
  });

  it('removes only this ref’s checkout and build tree by default', () => {
    cleanupCompileScratch(root, 'b13368', false);
    expect(fs.existsSync(path.join(root, 'src-b13368'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'build-b13368'))).toBe(false);
    // Another ref's scratch — a cancelled or in-flight run — is none of
    // this run's business.
    expect(fs.existsSync(path.join(root, 'src-b9999'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'build-b9999'))).toBe(true);
  });

  it('leaves everything in place when the source is kept', () => {
    cleanupCompileScratch(root, 'b13368', true);
    expect(fs.existsSync(path.join(root, 'src-b13368'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'build-b13368'))).toBe(true);
  });
});

describe('naming and resetting the finished compile', () => {
  let root: string;
  const installDir = 'source-b13368';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-rename-'));
    mockSettings = {
      modelsDirectory: '',
      backendDirectory: root,
      customBinaryPaths: [],
      backendDownloads: [
        {
          id: 'source-b13368',
          label: 'llama.cpp b13368 (Vulkan)',
          folder: 'source-b13368',
          version: 'b13368',
          installedAt: '2026-12-24T00:00:00.000Z',
        },
      ],
      selectedBackend: 'Default',
    };
    savedSettings = [];
    const dir = path.join(root, installDir);
    fs.mkdirSync(dir, { recursive: true });
    writeBackendMarker(dir, {
      id: 'source-b13368',
      label: 'llama.cpp b13368 (Vulkan)',
      llamaVersion: 'b13368',
      synapseVersion: '1.0.0-test',
      installedAt: '2026-12-24T00:00:00.000Z',
      target: 'source-b13368',
      assets: ['source archive b13368'],
    });
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('moves the label in both the record and the marker', () => {
    expect(renameBackendLabel('source-b13368', '  My nightly build  ')).toBe(
      true,
    );
    expect(mockSettings.backendDownloads[0].label).toBe('My nightly build');
    expect(savedSettings).toHaveLength(1);
    expect(readBackendMarker(path.join(root, installDir))?.label).toBe(
      'My nightly build',
    );
  });

  it('turns typed text into a folder name a path can hold', () => {
    // The `source-` prefix is what marks a folder as compiled here, so it
    // stays on whatever usable part of the name is left.
    expect(compileFolderFromName('My CUDA build')).toBe('source-My-CUDA-build');
    expect(compileFolderFromName('  source-nightly  ')).toBe('source-nightly');
    expect(compileFolderFromName('nightly/../cuda')).toBe(
      'source-nightly-cuda',
    );
    expect(compileFolderFromName('  ...  ')).toBeNull();
    expect(compileFolderFromName('///')).toBeNull();
    expect(compileFolderFromName('')).toBeNull();
  });

  it('moves the folder, the record and the marker id together', () => {
    const result = renameBackendFolder('source-b13368', 'My nightly build');
    expect(result).toEqual({
      folder: 'source-My-nightly-build',
      renamed: true,
    });
    expect(fs.existsSync(path.join(root, installDir))).toBe(false);
    const moved = path.join(root, 'source-My-nightly-build');
    expect(fs.existsSync(moved)).toBe(true);
    // The marker inside the folder still describes it, and the settings
    // record points at the new place — otherwise the inventory would show a
    // phantom old folder and an untracked new one.
    expect(readBackendMarker(moved)?.id).toBe('source-My-nightly-build');
    expect(readBackendMarker(moved)?.target).toBe('source-My-nightly-build');
    expect(readBackendMarker(moved)?.label).toBe('llama.cpp b13368 (Vulkan)');
    expect(mockSettings.backendDownloads[0].folder).toBe(
      'source-My-nightly-build',
    );
    expect(mockSettings.backendDownloads[0].id).toBe('source-My-nightly-build');
  });

  it('refuses a name another backend already uses', () => {
    fs.mkdirSync(path.join(root, 'source-taken'), { recursive: true });
    const result = renameBackendFolder('source-b13368', 'source-taken');
    expect(result.renamed).toBe(false);
    expect(result.folder).toBe('source-b13368');
    expect(result.error).toMatch(/already in source-taken/);
    expect(fs.existsSync(path.join(root, installDir))).toBe(true);
  });

  it('refuses to move the folder a running backend lives in', () => {
    mockSettings.selectedBackend = 'source-b13368';
    const result = renameBackendFolder('source-b13368', 'renamed');
    expect(result.renamed).toBe(false);
    expect(result.error).toMatch(/running that backend/);
    expect(fs.existsSync(path.join(root, installDir))).toBe(true);
  });

  it('leaves the install alone when nothing usable was typed', () => {
    const result = renameBackendFolder('source-b13368', '///');
    expect(result.renamed).toBe(false);
    expect(result.folder).toBe('source-b13368');
    expect(fs.existsSync(path.join(root, installDir))).toBe(true);
    // A name that already matches is not a move, and not an error.
    expect(renameBackendFolder('source-b13368', 'source-b13368')).toEqual({
      folder: 'source-b13368',
      renamed: false,
    });
  });

  it('refuses an empty name and a ref with no such install', () => {
    expect(renameBackendLabel('source-b13368', '   ')).toBe(false);
    expect(renameBackendLabel('source-b99999', 'Anything')).toBe(false);
    // Never an arbitrary path: only a compiled install folder is accepted.
    expect(renameBackendLabel('..\\..\\windows', 'Anything')).toBe(false);
    expect(renameBackendLabel('cuda-vulkan-x64', 'Anything')).toBe(false);
    expect(mockSettings.backendDownloads[0].label).toBe(
      'llama.cpp b13368 (Vulkan)',
    );
    expect(readBackendMarker(path.join(root, installDir))?.label).toBe(
      'llama.cpp b13368 (Vulkan)',
    );
    expect(savedSettings).toHaveLength(0);
  });

  it('reset only ever drops a finished run, never invents one', () => {
    // No run has gone through this module in the suite, so there is nothing
    // to clear — and crucially nothing half-built gets wiped either.
    expect(resetCompile()).toBe(false);
  });
});
