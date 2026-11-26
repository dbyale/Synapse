import {
  EXTERNAL_VISION_SETTING_ID,
  DRAFT_MODEL_SETTING_ID,
  PROJECTOR_SETTING_ID,
  PROFILE_SETTING_PROMPTS,
  blockedSettingId,
} from '../renderer/utils/profileSettingPrompts';
import type { Profile } from '../renderer/types/profile';

const externalProfile = (overrides: Partial<Profile> = {}): Profile =>
  ({
    id: 'p1',
    name: 'GPT-4o',
    useExternalServer: true,
    externalServerUrl: 'https://api.example.com/v1',
    externalModelName: 'gpt-4o',
    ...overrides,
  }) as Profile;

const localProfile = (overrides: Partial<Profile> = {}): Profile =>
  ({
    id: 'p2',
    name: 'Qwen Local',
    model: 'Qwen/Qwen3.5-4B.gguf',
    modelAuthor: 'Qwen',
    modelFolder: 'Qwen3.5-4B',
    modelFilename: 'Qwen3.5-4B.gguf',
    ...overrides,
  }) as Profile;

describe('blockedSettingId', () => {
  it('points at the Image Input setting for an external profile with no override', () => {
    expect(blockedSettingId(externalProfile(), true)).toBe(
      EXTERNAL_VISION_SETTING_ID,
    );
  });

  it('points at it when the profile is explicitly text-only', () => {
    expect(
      blockedSettingId(externalProfile({ externalVision: false }), true),
    ).toBe(EXTERNAL_VISION_SETTING_ID);
  });

  it('says nothing when the profile is already known to see images', () => {
    expect(
      blockedSettingId(externalProfile({ externalVision: true }), true),
    ).toBeNull();
  });

  it('says nothing for a local profile — that needs a projector file, not a switch', () => {
    expect(
      blockedSettingId(externalProfile({ useExternalServer: false }), false),
    ).toBeNull();
  });

  it('says nothing when there is no profile', () => {
    expect(blockedSettingId(null, true)).toBeNull();
    expect(blockedSettingId(undefined, true)).toBeNull();
  });
});

describe('external-vision prompt', () => {
  const prompt = PROFILE_SETTING_PROMPTS[EXTERNAL_VISION_SETTING_ID];

  it('reads and writes the same field the profile editor uses', () => {
    const profile = externalProfile();
    expect(prompt.read(profile)).toBeUndefined();

    const on = prompt.write(profile, true);
    expect(prompt.read(on)).toBe(true);

    const off = prompt.write(profile, false);
    expect(prompt.read(off)).toBe(false);

    // Anything that is not true/false is Auto, which is stored as no value.
    const auto = prompt.write(
      externalProfile({ externalVision: true }),
      undefined,
    );
    expect(prompt.read(auto)).toBeUndefined();
    expect(JSON.parse(JSON.stringify(auto)).externalVision).toBeUndefined();
  });

  it('returns a copy and leaves the stored profile alone', () => {
    const profile = externalProfile();
    const written = prompt.write(profile, true);

    expect(written).not.toBe(profile);
    expect(profile.externalVision).toBeUndefined();
    expect(written.useExternalServer).toBe(true);
    expect(written.externalServerUrl).toBe('https://api.example.com/v1');
    expect(written.externalModelName).toBe('gpt-4o');
  });

  it('only unblocks attachments when the value says images are allowed', () => {
    expect(prompt.unblocks(true)).toBe(true);
    expect(prompt.unblocks(false)).toBe(false);
    expect(prompt.unblocks(undefined)).toBe(false);
  });

  it('talks about uploading media rather than naming the refused file', () => {
    const text = prompt.description({ profile: externalProfile() });
    expect(text).toContain('Uploading media');
    expect(text).toContain('GPT-4o');
    expect(text).not.toMatch(/\.(png|jpg|txt)\b/);
  });

  it('blames Auto when nothing was reported and the setting when it said no', () => {
    expect(prompt.description({ profile: externalProfile() })).toContain(
      'reported nothing',
    );

    const explicit = prompt.description({
      profile: externalProfile({ externalVision: false }),
    });
    expect(explicit).toContain('Text only');
    expect(explicit).not.toContain('reported nothing');
  });

  it('needs the loaded profile re-applied before images reach the server', () => {
    expect(prompt.requiresReload).toBe(true);
  });
});

describe('draft-model prompt', () => {
  const prompt = PROFILE_SETTING_PROMPTS[DRAFT_MODEL_SETTING_ID];

  it('reads MTP out of the draft strategy list', () => {
    expect(prompt.read(localProfile())).toBe(false);
    expect(prompt.read(localProfile({ specType: ['ngram-simple'] }))).toBe(
      false,
    );
    expect(prompt.read(localProfile({ specType: ['draft-mtp'] }))).toBe(true);
  });

  it('turns MTP off without touching the other draft strategies', () => {
    const written = prompt.write(
      localProfile({ specType: ['draft-mtp', 'ngram-simple'] }),
      false,
    );

    expect(written.specType).toEqual(['ngram-simple']);
    expect(prompt.read(written)).toBe(false);
  });

  it('stores an emptied draft list as no value at all, as the editor does', () => {
    const written = prompt.write(
      localProfile({ specType: ['draft-mtp'] }),
      false,
    );

    expect(written.specType).toBeUndefined();
    expect(JSON.parse(JSON.stringify(written)).specType).toBeUndefined();
  });

  it('turns MTP back on without duplicating it', () => {
    const written = prompt.write(
      localProfile({ specType: ['draft-mtp', 'ngram-simple'] }),
      true,
    );

    expect(written.specType).toEqual(['draft-mtp', 'ngram-simple']);
  });

  it('returns a copy and leaves the stored profile alone', () => {
    const profile = localProfile({ specType: ['draft-mtp'] });
    const written = prompt.write(profile, false);

    expect(written).not.toBe(profile);
    expect(profile.specType).toEqual(['draft-mtp']);
    expect(written.model).toBe('Qwen/Qwen3.5-4B.gguf');
  });

  it('clears the failure by turning MTP off', () => {
    expect(prompt.unblocks(false)).toBe(true);
    expect(prompt.unblocks(true)).toBe(false);
    expect(prompt.unblocks(undefined)).toBe(false);
  });

  it('explains the fix while MTP is still on', () => {
    const text = prompt.description({
      profile: localProfile({ specType: ['draft-mtp'] }),
    });

    expect(text).toContain('Qwen Local');
    expect(text).toContain('Multi-Token Prediction');
    expect(text).toContain('Turn MTP off');
  });

  it('says there is nothing left to change once MTP is off', () => {
    const text = prompt.description({ profile: localProfile() });

    expect(text).toContain('nothing left to change');
  });

  it('needs the server started again, since drafting is a launch argument', () => {
    expect(prompt.requiresReload).toBe(true);
  });
});

describe('projector prompt', () => {
  const prompt = PROFILE_SETTING_PROMPTS[PROJECTOR_SETTING_ID];

  const mismatched = localProfile({
    projector: 'Qwen/projectors/mmproj-BF16.gguf',
    projectorFilename: 'mmproj-BF16.gguf',
    mmprojOffload: true,
  });

  it('reads whether a projector is on the profile', () => {
    expect(prompt.read(mismatched)).toBe(true);
    expect(prompt.read(localProfile())).toBe(false);
  });

  it('removes the projector and everything that names it', () => {
    const written = prompt.write(mismatched, false);

    expect(written.projector).toBeUndefined();
    expect(written.projectorFilename).toBeUndefined();
    expect(written.mmprojOffload).toBeUndefined();
    expect(prompt.read(written)).toBe(false);
  });

  it('keeps the projector when told the server is wrong', () => {
    const written = prompt.write(mismatched, true);

    expect(written.projector).toBe('Qwen/projectors/mmproj-BF16.gguf');
    expect(written.projectorFilename).toBe('mmproj-BF16.gguf');
  });

  it('returns a copy and leaves the stored profile alone', () => {
    const written = prompt.write(mismatched, false);

    expect(written).not.toBe(mismatched);
    expect(mismatched.projector).toBe('Qwen/projectors/mmproj-BF16.gguf');
    expect(written.model).toBe('Qwen/Qwen3.5-4B.gguf');
  });

  it('clears the failure by removing the projector', () => {
    expect(prompt.unblocks(false)).toBe(true);
    expect(prompt.unblocks(true)).toBe(false);
  });

  it('names the projector it is asking about', () => {
    const text = prompt.description({ profile: mismatched });

    expect(text).toContain('mmproj-BF16.gguf');
    expect(text).toContain('Remove it');
  });

  it('says there is nothing left to remove once it is gone', () => {
    const text = prompt.description({ profile: localProfile() });

    expect(text).toContain('nothing left to remove');
  });

  it('needs the server started again, since the projector is a launch argument', () => {
    expect(prompt.requiresReload).toBe(true);
  });
});
