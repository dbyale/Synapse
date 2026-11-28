import {
  matchKnownServerErrors,
  serverErrorSettingId,
  DRAFT_MODEL_SETTING_ID,
  PROJECTOR_SETTING_ID,
} from '../shared/serverErrors';

describe('matchKnownServerErrors', () => {
  it('names the MTP failure and the setting that clears it', () => {
    const log =
      '0.00.123.643 I llama.cpp build info\n' +
      '0.00.456.000 E ggml_mtp_init: failed to create MTP context\n';
    const matched = matchKnownServerErrors(log);

    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe('mtp-unsupported');
    expect(matched[0].settingId).toBe(DRAFT_MODEL_SETTING_ID);
    expect(matched[0].message).toContain('Model Does Not Support MTP');
  });

  it('names the projector mismatch even when the two halves are lines apart', () => {
    const log =
      '0.01.200.000 E load_mmproj: error: mismatch between text model n_embd = 4096\n' +
      'and mmproj n_embd = 1024\n';
    const matched = matchKnownServerErrors(log);

    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe('projector-mismatch');
    expect(matched[0].settingId).toBe(PROJECTOR_SETTING_ID);
  });

  it('interpolates the architecture it could not read, and offers no setting', () => {
    const matched = matchKnownServerErrors(
      "0.00.100.000 E model_common_init_kv_cache: unknown model architecture: 'mamba2'\n",
    );

    expect(matched[0].message).toContain('mamba2');
    expect(matched[0].settingId).toBeNull();
  });

  it('interpolates the file it could not open, and offers no setting', () => {
    const matched = matchKnownServerErrors(
      "0.00.050.000 E gguf_init_from_file: failed to open GGUF file 'D:\\models\\missing.gguf'\n",
    );

    expect(matched[0].message).toContain('missing.gguf');
    expect(matched[0].settingId).toBeNull();
  });

  // Both strings are verbatim stderr from the pinned llama-server. Nothing here
  // is guesswork: a flag Synapse names that the build rejects reaches the user
  // as these two lines and nothing else.
  it('names an unknown flag and sends the user to Custom Flags', () => {
    const matched = matchKnownServerErrors(
      'error: invalid argument: --kv-overrides\n',
    );

    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe('invalid-argument');
    expect(matched[0].message).toContain('--kv-overrides');
    expect(matched[0].message).toContain('Custom Flags');
    expect(matched[0].settingId).toBeNull();
  });

  it('passes on the replacement llama.cpp suggests for a retired flag', () => {
    const matched = matchKnownServerErrors(
      'error while handling argument "--draft-max": the argument has been removed. ' +
        'use --spec-draft-n-max or --spec-ngram-mod-n-max\n',
    );

    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe('removed-argument');
    expect(matched[0].message).toContain('--draft-max');
    expect(matched[0].message).toContain('--spec-draft-n-max');
    expect(matched[0].settingId).toBeNull();
  });

  // Draft type and draft file are two profile fields that have to agree, and
  // llama.cpp says so at startup rather than quietly drafting with something
  // else. These are its own sentences, from common_speculative_init.
  it('says which draft type the draft file actually carries', () => {
    const matched = matchKnownServerErrors(
      'common_speculative_init: --spec-type draft-dspark does not match the draft model: use draft-dflash2\n',
    );

    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe('draft-type-mismatch');
    expect(matched[0].message).toContain('draft-dflash2');
    expect(matched[0].message).toContain('draft-dspark');
  });

  it('says when a drafter needs a draft file the profile does not have', () => {
    const matched = matchKnownServerErrors(
      'common_speculative_init: --spec-type draft-lilicorr requires a DFlash draft model\n',
    );

    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe('draft-model-required');
    expect(matched[0].message).toContain('draft-lilicorr');
  });

  it('says when two drafters were asked to share one draft context', () => {
    const matched = matchKnownServerErrors(
      'common_speculative_init: draft-dflash, draft-dflash2, draft-dspark and draft-lilicorr cannot be combined\n',
    );

    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe('dflash-family-conflict');
    expect(matched[0].message).toContain('DFlash');
  });

  it('says when the backend has no such draft type', () => {
    // Verbatim from the pinned llama-server rejecting an unknown value; a
    // profile that names a v1.1.0-only type on an older backend fails here.
    const matched = matchKnownServerErrors(
      'error while handling argument "--spec-type": unknown speculative type: bogus-type\n\n' +
        'usage:\n--spec-type none,draft-simple,draft-eagle3\n',
    );

    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe('unknown-spec-type');
    expect(matched[0].message).toContain('bogus-type');
  });

  it('says nothing about a log it does not recognise', () => {
    expect(
      matchKnownServerErrors('0.00.100.000 I srv  update_slots: all done'),
    ).toEqual([]);
    expect(matchKnownServerErrors('')).toEqual([]);
  });

  it('reports every failure it knows, in table order', () => {
    const log =
      "unknown model architecture: 'deepseekv3'\n" +
      'failed to create MTP context\n';
    const matched = matchKnownServerErrors(log);

    expect(matched.map((e) => e.id)).toEqual([
      'unknown-architecture',
      'mtp-unsupported',
    ]);
  });
});

describe('serverErrorSettingId', () => {
  it('skips the failures no setting can fix to reach the one a setting can', () => {
    const log =
      "unknown model architecture: 'deepseekv3'\n" +
      'failed to create MTP context\n';

    expect(serverErrorSettingId(log)).toBe(DRAFT_MODEL_SETTING_ID);
  });

  it('says nothing when every failure needs a different model, not a setting', () => {
    expect(
      serverErrorSettingId("failed to open GGUF file 'D:\\models\\x.gguf'"),
    ).toBeNull();
  });

  it('says nothing about a log it does not recognise', () => {
    expect(serverErrorSettingId('srv  update_slots: all done')).toBeNull();
  });
});
