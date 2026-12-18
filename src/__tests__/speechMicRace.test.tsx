/* eslint-disable class-methods-use-this, lines-between-class-members */
/**
 * A microphone that opens after its take is already over.
 *
 * `getUserMedia` answers on the operating system's clock, not the page's: the
 * user can press stop, press Cancel, navigate away, or start a new press while
 * the permission is still being decided. Before the take counter existed, the
 * grant landed after all of those and built a live capture graph anyway — the
 * OS microphone light stayed on with no strip on screen to turn it off, the
 * one failure the user cannot act on. These tests are that bug.
 */
import { act, renderHook } from '@testing-library/react';
import { useVoiceRecorder } from '../renderer/components/speech/useVoiceRecorder';

/** One `getUserMedia` call the test releases by hand, so "the grant arrives
 *  late" is something the test times rather than something it hopes for. */
interface Grant {
  stream: MediaStream;
  promise: Promise<MediaStream>;
  resolve: () => void;
  stopped: () => boolean;
}

const makeGrant = (): Grant => {
  let stopped = false;
  const track = {
    stop: () => {
      stopped = true;
    },
    label: 'fake microphone',
    getSettings: () => ({ sampleRate: 48000 }),
  };
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  let resolveGrant: (stream: MediaStream) => void = () => {};
  const promise = new Promise<MediaStream>((resolve) => {
    resolveGrant = resolve;
  });
  return {
    stream,
    promise,
    resolve: () => resolveGrant(stream),
    stopped: () => stopped,
  };
};

let contextsBuilt = 0;

/** The smallest AudioContext the recorder's graph accepts. Nothing here
 *  actually produces audio; the tests are about who owns the stream. */
class FakeAudioContext {
  sampleRate = 16000;
  state = 'running';
  destination = {};
  constructor() {
    contextsBuilt += 1;
  }
  createMediaStreamSource() {
    return { connect: () => {}, disconnect: () => {} };
  }
  createScriptProcessor() {
    return { connect: () => {}, disconnect: () => {}, onaudioprocess: null };
  }
  createGain() {
    return {
      gain: { value: 1 },
      connect: () => {},
      disconnect: () => {},
    };
  }
  close() {
    this.state = 'closed';
    return Promise.resolve();
  }
}

const settle = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

let lines: string[] = [];
let grants: Grant[] = [];

beforeEach(() => {
  contextsBuilt = 0;
  lines = [];
  grants = [];
  jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  Object.defineProperty(window.navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: () => {
        const grant = makeGrant();
        grants.push(grant);
        return grant.promise;
      },
    },
  });
  (window as any).AudioContext = FakeAudioContext;
});

afterEach(() => {
  jest.restoreAllMocks();
});

const handedBack = 'the microphone opened after the take was already over';

describe('a microphone grant that arrives after the take moved on', () => {
  it('closes the device when stop was pressed while permission was pending', async () => {
    const { result } = renderHook(() => useVoiceRecorder({}));
    let started: Promise<void>;
    act(() => {
      started = result.current.start();
    });
    await settle();
    expect(result.current.phase).toBe('starting');

    // Stop while `getUserMedia` is still out there — exactly what a quick
    // double-press looks like from the page's side.
    await act(async () => {
      await result.current.stop();
    });

    await act(async () => {
      grants[0].resolve();
      await started;
    });

    expect(grants[0].stopped()).toBe(true);
    // No capture graph was ever built for the late grant.
    expect(contextsBuilt).toBe(0);
    expect(result.current.live).toBe(false);
    expect(result.current.phase).toBe('idle');
    expect(lines.join('\n')).toContain(handedBack);
  });

  it('closes the device when the take was cancelled while permission was pending', async () => {
    const { result } = renderHook(() => useVoiceRecorder({}));
    let started: Promise<void>;
    act(() => {
      started = result.current.start();
    });
    await settle();
    act(() => {
      result.current.cancel();
    });

    await act(async () => {
      grants[0].resolve();
      await started;
    });

    expect(grants[0].stopped()).toBe(true);
    expect(contextsBuilt).toBe(0);
    expect(result.current.live).toBe(false);
  });

  it('closes the device when the page unmounted while permission was pending', async () => {
    const { result, unmount } = renderHook(() => useVoiceRecorder({}));
    let started: Promise<void>;
    act(() => {
      started = result.current.start();
    });
    await settle();
    unmount();

    await act(async () => {
      grants[0].resolve();
      await started;
    });

    expect(grants[0].stopped()).toBe(true);
    expect(contextsBuilt).toBe(0);
  });

  it('a second press invalidates the first grant instead of stacking two graphs', async () => {
    const { result } = renderHook(() => useVoiceRecorder({}));
    let first: Promise<void>;
    let second: Promise<void>;
    act(() => {
      first = result.current.start();
    });
    await settle();
    act(() => {
      second = result.current.start();
    });
    await settle();
    expect(grants).toHaveLength(2);

    await act(async () => {
      grants[0].resolve();
      await first;
    });
    // The first press's grant lands after the second press replaced it, so
    // the device is handed straight back.
    expect(grants[0].stopped()).toBe(true);
    expect(contextsBuilt).toBe(0);

    await act(async () => {
      grants[1].resolve();
      await second;
    });
    // The current press's grant is the one that gets the graph.
    expect(contextsBuilt).toBe(1);
    expect(result.current.live).toBe(true);
    expect(result.current.phase).toBe('recording');
    await act(async () => {
      await result.current.stop();
    });
    expect(grants[1].stopped()).toBe(true);
    expect(result.current.live).toBe(false);
  });

  it('still records normally when the grant arrives while the press is live', async () => {
    const { result } = renderHook(() => useVoiceRecorder({}));
    let started: Promise<void>;
    act(() => {
      started = result.current.start();
    });
    await act(async () => {
      grants[0].resolve();
      await started;
    });

    expect(result.current.phase).toBe('recording');
    expect(result.current.live).toBe(true);
    expect(contextsBuilt).toBe(1);
    expect(lines.join('\n')).not.toContain(handedBack);

    await act(async () => {
      await result.current.stop();
    });
    // A take that ends on its own releases the device the ordinary way.
    expect(grants[0].stopped()).toBe(true);
    expect(result.current.live).toBe(false);
  });
});
