import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  resolveOpenablePath,
  FileSystemSettings,
} from '../main/functions/fileSystem';

// A real temp directory so the existence check behaves like production.
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-openable-'));
const hostDir = path.join(base, 'host');
fs.mkdirSync(hostDir, { recursive: true });
fs.writeFileSync(path.join(hostDir, 'notes.txt'), 'hi');
const nested = path.join(hostDir, 'docs');
fs.mkdirSync(nested);
fs.writeFileSync(path.join(nested, 'report.pdf'), 'hi');

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const settings: FileSystemSettings = {
  allowedDirectories: [],
  hostDirectory: hostDir,
  maxReadSize: 40000,
};

describe('resolveOpenablePath', () => {
  it('resolves relative source paths against the host directory', () => {
    expect(resolveOpenablePath('notes.txt', settings)).toBe(
      path.join(hostDir, 'notes.txt'),
    );
    expect(resolveOpenablePath('docs/report.pdf', settings)).toBe(
      path.join(hostDir, 'docs', 'report.pdf'),
    );
  });

  it('accepts absolute paths as-is', () => {
    const abs = path.join(hostDir, 'notes.txt');
    expect(resolveOpenablePath(abs, settings)).toBe(abs);
  });

  it('converts file:// URLs to filesystem paths', () => {
    const abs = path.join(hostDir, 'notes.txt');
    const url = `file:///${abs.replace(/\\/g, '/')}`;
    expect(resolveOpenablePath(url, settings)).toBe(abs);
  });

  it('rejects empty, non-string and unsanitizable values', () => {
    expect(resolveOpenablePath('', settings)).toBeNull();
    expect(resolveOpenablePath('   ', settings)).toBeNull();
    expect(resolveOpenablePath(undefined, settings)).toBeNull();
    expect(resolveOpenablePath(42, settings)).toBeNull();
    // sanitizePath strips these to nothing.
    expect(resolveOpenablePath('";`{', settings)).toBeNull();
  });

  it('rejects nonexistent paths, including web redirect tokens', () => {
    expect(resolveOpenablePath('missing.txt', settings)).toBeNull();
    expect(
      resolveOpenablePath('/go/v1/AZU594FShGc8ayhyGAFUX33CCwZo', settings),
    ).toBeNull();
    expect(resolveOpenablePath('https://example.com/x', settings)).toBeNull();
  });

  it('enforces the allowed-directories boundary', () => {
    const scoped: FileSystemSettings = {
      allowedDirectories: [path.join(hostDir, 'docs')],
      hostDirectory: hostDir,
      maxReadSize: 40000,
    };
    expect(resolveOpenablePath('docs/report.pdf', scoped)).toBe(
      path.join(hostDir, 'docs', 'report.pdf'),
    );
    expect(resolveOpenablePath('notes.txt', scoped)).toBeNull();
  });
});
