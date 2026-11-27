import { fitFailureLog } from '../main/chat';
import { formatFitLog } from '../main/estimator';

// A profile load fails in one of two places, and the chat page's "See Full Log"
// button has to open the log of the one that actually failed: llama-server's
// stderr for a startup failure, llama-fit-params' output for a failure in the
// memory optimizer, where no server ever started. jest hoists the electron mock
// above the imports.
jest.mock('electron', () => {
  const osm = require('os');
  const fsp = require('fs');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-faillog-'));
  return {
    app: {
      getPath: () => dir,
      getAppPath: () => pth.join(__dirname, '../..'),
      getName: () => 'Synapse',
      isPackaged: false,
    },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (buf: Buffer) => buf.toString(),
    },
  };
});

describe('formatFitLog', () => {
  it('names the command that was asked for, then both streams', () => {
    const log = formatFitLog(
      '/backends/win-vulkan-x64/bin/llama-fit-params',
      ['-m', 'model.gguf', '-c', '8192', '-ngl', 'auto', '--fit', 'on'],
      '-c 8192 -ngl 24',
      'ggml_vulkan: Vulkan0 unavailable\nGGML_ASSERT failed',
    );

    expect(log.split('\n')[0]).toBe(
      '$ /backends/win-vulkan-x64/bin/llama-fit-params -m model.gguf ' +
        '-c 8192 -ngl auto --fit on',
    );
    expect(log).toContain('--- stdout ---');
    expect(log).toContain('-c 8192 -ngl 24');
    expect(log).toContain('--- stderr ---');
    expect(log).toContain('GGML_ASSERT failed');
  });

  it('leaves out the streams that wrote nothing', () => {
    const log = formatFitLog(
      '/bin/llama-fit-params',
      ['-m', 'model.gguf'],
      '',
      '',
    );

    expect(log).toBe('$ /bin/llama-fit-params -m model.gguf');
  });

  it('keeps the tail of a stream too long for IPC', () => {
    const stderr = `HEAD ${'x'.repeat(40_000)} TAIL`;
    const log = formatFitLog('/bin/llama-fit-params', [], '', stderr);

    expect(log).toContain('TAIL');
    expect(log).not.toContain('HEAD');
    expect(log).toContain('…');
    expect(log.length).toBeLessThan(21_000);
  });
});

describe('fitFailureLog', () => {
  it('shows the llama-fit-params run, never a server log, when a run failed', () => {
    const error = Object.assign(
      new Error(
        'llama-fit-params failed (-m model.gguf): exit code 1\nassert line',
      ),
      {
        fitLog:
          '$ /bin/llama-fit-params -m model.gguf\n--- stderr ---\nassert line',
      },
    );

    const log = fitFailureLog(error);

    expect(log.source).toBe('fit');
    expect(log.text).toContain('--- stderr ---');
    expect(log.text).not.toContain('(no server output captured)');
  });

  it('falls back to the stage message when the run never started', () => {
    const log = fitFailureLog(
      new Error('llama-fit-params binary not found at /bin/llama-fit-params.'),
    );

    expect(log.source).toBe('fit');
    expect(log.text).toContain('binary not found');
  });
});
