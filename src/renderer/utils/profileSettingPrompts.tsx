import type { ReactNode } from 'react';
import ExternalVisionSetting from '../components/settingsShared/ExternalVisionSetting';
import type { Profile } from '../types/profile';

/**
 * The catalogue of profile settings that can be asked about outside the profile
 * editor. A chat that refuses an image, or a tool that could not load, looks its
 * setting up here and shows it in SettingPromptModal — so adding a setting to
 * that popup means describing it once, not touching the page that noticed the
 * problem.
 *
 * Two rules for anything added here:
 *   write must be pure (return a copy) and self-validating — the popup saves
 *   straight to the profile store, with none of EditProfileModal's validation or
 *   restart confirmation in the way.
 *   requiresReload says whether the loaded profile has to be re-applied in the
 *   main process for the change to take effect.
 */

export interface SettingPromptContext {
  profile: Profile;
}

export interface ProfileSettingPrompt {
  id: string;
  title: string;
  description: (ctx: SettingPromptContext) => string;
  read: (profile: Profile) => unknown;
  write: (profile: Profile, value: unknown) => Profile;
  render: (value: unknown, onChange: (value: unknown) => void) => ReactNode;
  requiresReload: boolean;
  /** True when this value lets through the attachment that opened the prompt. */
  unblocks: (value: unknown) => boolean;
}

export const EXTERNAL_VISION_SETTING_ID = 'external-vision';

// The popup hands back whatever its control selected; anything that is not
// true/false is Auto, which the profile stores as no value at all.
function toVisionOverride(value: unknown): boolean | undefined {
  if (value === true) return true;
  if (value === false) return false;
  return undefined;
}

export const PROFILE_SETTING_PROMPTS: Record<string, ProfileSettingPrompt> = {
  [EXTERNAL_VISION_SETTING_ID]: {
    id: EXTERNAL_VISION_SETTING_ID,
    title: 'This profile is not set up for images',
    // Two different stories: Auto found nothing to ask, an explicit choice said
    // no. The fix is the same, but the honest sentence is not. The refused file
    // is never named — the popup is about the setting, not one filename.
    description: ({ profile }) => {
      if (profile.externalVision === false) {
        return `Uploading media needs the server to accept image input, and ${profile.name} is set to Text only. Choose Images here if its server does take them.`;
      }
      return `Uploading media needs the server to accept image input. Synapse asks the server when a profile loads, and ${profile.name}'s server reported nothing. If it does accept images — gpt-4o, or llama.cpp started with a projector — choose Images here.`;
    },
    read: (profile) => profile.externalVision,
    // Auto is stored as no value at all, which is the same state the profile
    // editor leaves the field in.
    write: (profile, value) => ({
      ...profile,
      externalVision: toVisionOverride(value),
    }),
    render: (value, onChange) => (
      <ExternalVisionSetting
        value={value as boolean | undefined}
        onChange={onChange}
        compact
      />
    ),
    // Vision is resolved when the profile loads, so the main process has to
    // re-run that step before images reach the server.
    requiresReload: true,
    unblocks: (value) => value === true,
  },
};

/**
 * Which setting explains a refused image or video, or null when nothing can:
 * an external profile that has not been told it can see images. A local profile
 * needs a projector file rather than a switch, so it keeps its plain message.
 */
export function blockedSettingId(
  profile: Profile | null | undefined,
  isExternal: boolean,
): string | null {
  if (!profile) return null;
  if (isExternal && profile.externalVision !== true) {
    return EXTERNAL_VISION_SETTING_ID;
  }
  return null;
}
