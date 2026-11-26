import {
  EXTERNAL_VISION_SETTING_ID,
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
