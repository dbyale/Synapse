/**
 * Regression guard for the MSVC environment capture. The vcvars call is a
 * composite cmd.exe line (`call "..." >nul 2>&1 && set`), and execFile's
 * default argument quoting escapes its embedded quotes for MSVC argv rules
 * — cmd then fails the call with a bare "Command failed". The fix is
 * windowsVerbatimArguments, and the only honest proof is running it for
 * real, so this suite does exactly that on Windows machines that have a VC++
 * install (a dev box or a CI windows runner); elsewhere it steps aside.
 */

import os from 'os';

import { getMsvcEnvironment } from '../main/toolchain';

// toolchain.ts imports electron and the settings store for its install side;
// the MSVC capture needs neither, but the module does at import time.
// (ts-jest hoists these jest.mock calls above the imports.)
jest.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    getVersion: () => '1.0.0-test',
  },
}));
jest.mock('../main/settings', () => ({
  loadSettings: () => ({
    modelsDirectory: '',
    toolsDirectory: '',
  }),
  getModelsDirectory: () => '',
}));

const describeWindows = process.platform === 'win32' ? describe : describe.skip;

describeWindows('getMsvcEnvironment', () => {
  it('captures the developer environment from vcvars64.bat', async () => {
    const env = await getMsvcEnvironment();
    if (!env) {
      // No VS installation on this machine — nothing to capture, and the
      // capture itself reported no failure.
      return;
    }
    // vcvars sets these; a broken quoting of the composite line throws
    // before anything could be parsed instead. cmd's `set` prints the path
    // as `Path`, so read it case-insensitively.
    expect(env.VSCMD_ARG_TGT_ARCH).toBe('x64');
    const pathKey = Object.keys(env).find(
      (key) => key.toLowerCase() === 'path',
    );
    expect(env[pathKey!] ?? '').toMatch(/VC\\Tools\\MSVC/i);
  }, 90000);
});
