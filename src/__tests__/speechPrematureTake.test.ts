/** @jest-environment node */
/**
 * A take that arrives before the recogniser can answer it.
 *
 * The measured fact behind every case here: on the pinned build the recogniser's
 * socket answers seven seconds before its weights are read
 * (`503 {"error":{"message":"Loading model","type":"unavailable_error","code":503}}`),
 * and before the socket exists the request is refused outright. A clip that runs
 * into either has not been recognised, and the user is expected to hear the
 * difference: the strip goes back to "the model is loading" and the same bytes go
 * out again, instead of the take ending in a failure they did not cause.
 */
import { postClip, setSpeechEventCallback } from '../main/speech';

// main/speech.ts reads settings at import time — same electron stub the other
// main-side speech suites use.
jest.mock('electron', () => {
  const osm = require('os');
  const fsp = require('fs');
  const pth = require('path');
  const dir = fsp.mkdtempSync(pth.join(osm.tmpdir(), 'synapse-asr-take-'));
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

const LOADING_BODY =
  '{"error":{"message":"Loading model","type":"unavailable_error","code":503}}';

/** One clip, sent as many times as the test asks for. */
const CLIP = new Uint8Array(32).fill(7);

const clipForm = (): FormData => {
  const form = new FormData();
  form.append('file', new Blob([CLIP], { type: 'audio/wav' }), 'take.wav');
  form.append('stream', 'true');
  return form;
};

const refused = (): Response =>
  new Response(LOADING_BODY, {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });

const accepted = (text: string): Response =>
  new Response(`data: {"text":"${text}"}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

const connectionRefused = (): TypeError =>
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    }),
  });

interface Attempt {
  url: string;
  bytes: number;
}

const transport = (respond: (n: number) => Response | Promise<Response>) => {
  const seen: Attempt[] = [];
  const impl = async (url: unknown, init: RequestInit): Promise<Response> => {
    const form = init.body as FormData;
    seen.push({ url: String(url), bytes: (form.get('file') as Blob).size });
    return respond(seen.length);
  };
  return { seen, impl: impl as unknown as typeof fetch };
};

const job = (): { id: string; controller: AbortController } => ({
  id: 'take-1',
  controller: new AbortController(),
});

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

const callPostClip = (opts: {
  fetchImpl: typeof fetch;
  recover: () => Promise<{ port: number; apiKey: string | null }>;
  job: { id: string; controller: AbortController };
  watchdog?: Partial<{ pauseWatchdog: () => void; armWatchdog: () => void }>;
}) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = opts.fetchImpl;
  return postClip({
    job: opts.job,
    srv: { port: 41000, apiKey: 'key-one' },
    buildForm: clipForm,
    recover: opts.recover,
    pauseWatchdog: opts.watchdog?.pauseWatchdog ?? (() => {}),
    armWatchdog: opts.watchdog?.armWatchdog ?? (() => {}),
  }).finally(() => {
    globalThis.fetch = originalFetch;
  });
};

describe('a take sent to a recogniser that is still coming up', () => {
  let events: unknown[] = [];

  beforeEach(() => {
    events = [];
    setSpeechEventCallback((event) => {
      events.push(event);
    });
  });

  afterEach(() => {
    setSpeechEventCallback(null);
  });

  it('keeps the clip and sends it again once the model can answer', async () => {
    const transportOne = transport((n) =>
      n === 1 ? refused() : accepted('hello'),
    );
    const recovered = jest.fn(async () => ({ port: 41001, apiKey: 'key-two' }));
    const jobOne = job();

    const sent = await callPostClip({
      fetchImpl: transportOne.impl,
      recover: recovered,
      job: jobOne,
    });

    // The take is not over: the same bytes reach the recogniser that came back.
    expect(sent.res.status).toBe(200);
    expect(transportOne.seen).toHaveLength(2);
    expect(transportOne.seen[0].bytes).toBe(CLIP.length);
    expect(transportOne.seen[1].bytes).toBe(CLIP.length);
    expect(transportOne.seen[1].url).toContain('41001');
    expect(recovered).toHaveBeenCalledTimes(1);

    // And the strip is told which kind of wait this is: loading, then recognising
    // again — never an error.
    expect(events.map((e) => (e as { type: string }).type)).toEqual([
      'loading',
      'start',
    ]);
  });

  it('treats a refused connection the same way, because it means the same thing', async () => {
    let attempt = 0;
    const transportOne = transport(() => {
      attempt += 1;
      if (attempt === 1) throw connectionRefused();
      return accepted('hello');
    });
    const sent = await callPostClip({
      fetchImpl: transportOne.impl,
      recover: async () => ({ port: 41002, apiKey: null }),
      job: job(),
    });
    expect(sent.res.status).toBe(200);
    expect(transportOne.seen).toHaveLength(2);
  });

  it('spends its retry on the clip, not on the request clock', async () => {
    const order: string[] = [];
    await callPostClip({
      fetchImpl: transport((n) => (n === 1 ? refused() : accepted('hello')))
        .impl,
      recover: async () => {
        order.push('recover');
        return { port: 41003, apiKey: null };
      },
      job: job(),
      watchdog: {
        pauseWatchdog: () => order.push('pause'),
        armWatchdog: () => order.push('arm'),
      },
    });
    // The 60 s-plus request budget measures a request. A model load has a
    // watchdog of its own, so the request clock is stopped around the wait and
    // restarted for the send that follows it.
    expect(order).toEqual(['pause', 'recover', 'arm']);
  });

  it('gives up honestly when the second attempt is refused as well', async () => {
    const transportOne = transport(() => refused());
    const recovered = jest.fn(async () => ({ port: 41004, apiKey: null }));

    const sent = await callPostClip({
      fetchImpl: transportOne.impl,
      recover: recovered,
      job: job(),
    });

    expect(sent.res.status).toBe(503);
    expect(sent.errorBody).toContain('Loading model');
    expect(transportOne.seen).toHaveLength(2);
    // One retry. A second refusal is reported rather than retried into a hang.
    expect(recovered).toHaveBeenCalledTimes(1);
  });

  it('does not retry a failure that is about the clip rather than the model', async () => {
    const transportOne = transport(
      () =>
        new Response('{"error":{"message":"invalid audio format"}}', {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const recovered = jest.fn(async () => ({ port: 41005, apiKey: null }));

    const sent = await callPostClip({
      fetchImpl: transportOne.impl,
      recover: recovered,
      job: job(),
    });

    expect(sent.res.status).toBe(400);
    expect(sent.errorBody).toContain('invalid audio format');
    expect(transportOne.seen).toHaveLength(1);
    expect(recovered).not.toHaveBeenCalled();
  });

  it('says what a second refusal means instead of "fetch failed"', async () => {
    // Measured in the live suite: a take that reached a half-started process
    // once reaches it twice if the recovery hands back the same one, and the
    // socket error on its own is not something to act on.
    let attempt = 0;
    const transportOne = transport(() => {
      attempt += 1;
      throw connectionRefused();
    });
    const sent = callPostClip({
      fetchImpl: transportOne.impl,
      recover: async () => ({ port: 41007, apiKey: null }),
      job: job(),
    });
    await expect(sent).rejects.toThrow(
      /still starting and never took the clip/,
    );
    // Twice, then reported: the queue does not turn into a loop.
    expect(transportOne.seen).toHaveLength(2);
    expect(attempt).toBe(2);
  });

  it('reads a refused connection even when the socket errors are nested', async () => {
    // Node puts the socket error on `cause`, and puts them in an `errors` array
    // when the address resolved to more than one family. Which shape arrives is
    // Node's choice, so the queueing decision cannot depend on it.
    let attempt = 0;
    const transportOne = transport(() => {
      attempt += 1;
      if (attempt === 1)
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED'), {
            name: 'AggregateError',
            errors: [
              Object.assign(new Error('connect ECONNREFUSED'), {
                code: 'ECONNREFUSED',
              }),
            ],
          }),
        });
      return accepted('hello');
    });
    const sent = await callPostClip({
      fetchImpl: transportOne.impl,
      recover: async () => ({ port: 41008, apiKey: null }),
      job: job(),
    });
    expect(sent.res.status).toBe(200);
    expect(transportOne.seen).toHaveLength(2);
  });

  it('stops waiting when the take is cancelled while the model comes back up', async () => {
    const jobOne = job();
    const transportOne = transport(() => refused());

    const sent = callPostClip({
      fetchImpl: transportOne.impl,
      // A load that will take a while — long enough for the user to press stop.
      recover: async () => {
        await wait(500);
        return { port: 41006, apiKey: null };
      },
      job: jobOne,
    });

    // Let the first refusal land, then cancel.
    await wait(120);
    jobOne.controller.abort();

    await expect(sent).rejects.toThrow(/cancelled/i);
    // One request: the queue is emptied, not restarted behind a load the user
    // has just walked away from.
    expect(transportOne.seen).toHaveLength(1);
  });
});
