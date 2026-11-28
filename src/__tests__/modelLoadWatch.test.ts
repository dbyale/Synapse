import {
  isModelLoadFailure,
  loadEventProgress,
  takeModelLoadFrames,
} from '../main/chat';

// The frames below are verbatim from the pinned llama-server (b12774) while it
// loads a 4B model, and from a load that failed inside load_model. They are the
// only account of a startup llama.cpp gives: /health answers 503 "Loading
// model" until the model is up, so everything Synapse shows during the wait
// comes from these bytes. jest hoists the electron mock above the imports.
jest.mock('electron', () => {
  const osm = require('os');
  const fsp = require('fs');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-load-'));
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

const LOADING_FRAME =
  'data: {"model":"C:\\\\Users\\\\endpl\\\\AppData\\\\Roaming\\\\Synapse\\\\models\\\\ISTA-DASLab\\\\Qwen3.5-4B-GGUF-GSQ\\\\Qwen3.5-4B-Q2_K_XL.gguf","event":"status_change","data":{"progress":{"stages":["text_model"],"current":"text_model","value":0.42546480894088745},"status":"loading"}}\n\n';

const FAILED_FRAME =
  'data: {"model":"C:\\\\Users\\\\endpl\\\\AppData\\\\Roaming\\\\Synapse\\\\models\\\\ISTA-DASLab\\\\Qwen3.5-4B-GGUF-GSQ\\\\Qwen3.5-4B-Q2_K_XL.gguf","event":"status_change","data":{"exit_code":1,"status":"unloaded"}}\n\n';

describe('takeModelLoadFrames', () => {
  it('reads every complete frame and keeps nothing over', () => {
    const { rest, events } = takeModelLoadFrames(LOADING_FRAME + FAILED_FRAME);
    expect(rest).toBe('');
    expect(events).toHaveLength(2);
    expect(events[0].data.status).toBe('loading');
    expect(events[1].data.status).toBe('unloaded');
  });

  it('waits for a frame that arrives in two reads', () => {
    const half = Math.floor(LOADING_FRAME.length / 2);
    const first = takeModelLoadFrames(LOADING_FRAME.slice(0, half));
    expect(first.events).toEqual([]);
    const second = takeModelLoadFrames(first.rest + LOADING_FRAME.slice(half));
    expect(second.events).toHaveLength(1);
    expect(second.rest).toBe('');
  });

  it('drops a frame it cannot parse without losing the ones after it', () => {
    const { events } = takeModelLoadFrames(
      `data: {not json}\n\n${LOADING_FRAME}`,
    );
    expect(events).toHaveLength(1);
    expect(events[0].data.status).toBe('loading');
  });
});

describe('loadEventProgress', () => {
  it("reads the percent out of the pinned build's own frame", () => {
    const { events } = takeModelLoadFrames(LOADING_FRAME);
    expect(loadEventProgress(events[0])).toBe(43);
  });

  it('weighs a stage by its place so three stages drive one bar', () => {
    // server-context.cpp fires text_model, then spec_model, then mmproj_model,
    // and each one reports 0..1 as if it were the whole job.
    const at = (stages: string[], current: string, value: number) =>
      loadEventProgress({
        event: 'status_change',
        data: { status: 'loading', progress: { stages, current, value } },
      });
    expect(at(['text_model'], 'text_model', 0.5)).toBe(50);
    expect(at(['text_model', 'spec_model'], 'spec_model', 0)).toBe(50);
    expect(at(['text_model', 'spec_model'], 'spec_model', 0.5)).toBe(75);
    expect(
      at(['text_model', 'spec_model', 'mmproj_model'], 'mmproj_model', 1),
    ).toBe(100);
    // A stage name from a newer build still yields an honest number rather than
    // a division by nothing.
    expect(at([], 'something_new', 0.4)).toBe(40);
  });

  it('says nothing when the build reports no progress', () => {
    expect(
      loadEventProgress({
        event: 'status_change',
        data: { status: 'loading' },
      }),
    ).toBeNull();
    expect(loadEventProgress({ event: 'misc' })).toBeNull();
  });

  it('closes the bar when the model is up', () => {
    expect(
      loadEventProgress({ event: 'status_change', data: { status: 'loaded' } }),
    ).toBe(100);
  });
});

describe('isModelLoadFailure', () => {
  it('recognises the frame that means the server is exiting', () => {
    const { events } = takeModelLoadFrames(FAILED_FRAME);
    expect(isModelLoadFailure(events[0])).toBe(true);
    expect(isModelLoadFailure(events[1])).toBe(false);
  });

  it('needs an exit code, because unloaded alone is a model going away', () => {
    expect(
      isModelLoadFailure({
        event: 'status_change',
        data: { status: 'unloaded' },
      }),
    ).toBe(false);
  });
});
