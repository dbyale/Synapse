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
