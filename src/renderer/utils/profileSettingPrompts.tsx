import type { ReactNode } from 'react';
import ExternalVisionSetting from '../components/settingsShared/ExternalVisionSetting';
import MtpDraftSetting from '../components/settingsShared/MtpDraftSetting';
import ProjectorSetting from '../components/settingsShared/ProjectorSetting';
import {
  DRAFT_MODEL_SETTING_ID,
  PROJECTOR_SETTING_ID,
} from '../../shared/serverErrors';
import type { Profile } from '../types/profile';

/**
 * The catalogue of profile settings that can be asked about outside the profile
 * editor. A chat that refuses an image, or a server that would not start, looks
 * its setting up here and shows it in SettingPromptModal — so adding a setting
 * to that popup means describing it once, not touching the page that noticed
 * the problem.
 *
 * Two rules for anything added here:
 *   write must be pure (return a copy) and self-validating — the popup saves
 *   straight to the profile store, with none of EditProfileModal's validation or
 *   restart confirmation in the way.
 *   requiresReload says whether the loaded profile has to be re-applied in the
 *   main process for the change to take effect.
 */

// Named in shared/serverErrors so the main process can point at them when it
// recognises a server failure; re-exported so the chat page imports them from
// one place.
export { DRAFT_MODEL_SETTING_ID, PROJECTOR_SETTING_ID };

export interface SettingPromptContext {
  profile: Profile;
}

export interface ProfileSettingPrompt {
  id: string;
  title: string;
  description: (ctx: SettingPromptContext) => string;
  read: (profile: Profile) => unknown;
  write: (profile: Profile, value: unknown) => Profile;
  render: (
    value: unknown,
    onChange: (value: unknown) => void,
    ctx: SettingPromptContext,
  ) => ReactNode;
  requiresReload: boolean;
  /** True when this value clears the problem that opened the prompt. */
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

// MTP is one entry in the profile's draft-strategy list. Turning it off leaves
// every other strategy — and an external draft model — exactly as it was, and
// an empty list is stored as no value at all, the same state the profile editor
// writes.
const MTP_DRAFT_TYPE = 'draft-mtp';

function hasMtpDraft(profile: Profile): boolean {
  return (profile.specType ?? []).includes(MTP_DRAFT_TYPE);
}

function withMtpDraft(profile: Profile, on: boolean): string[] | undefined {
  const current = profile.specType ?? [];
  const next = on
    ? Array.from(new Set([...current, MTP_DRAFT_TYPE]))
    : current.filter((type) => type !== MTP_DRAFT_TYPE);
  return next.length > 0 ? next : undefined;
}

// The projector is a file path plus the name shown to the user, and removing it
// means all three fields: a leftover filename with no path would come back on
// the next export or edit.
function withoutProjector(profile: Profile): Profile {
  const next = { ...profile };
  delete next.projector;
  delete next.projectorFilename;
  delete next.mmprojOffload;
  return next;
}

function projectorNameOf(profile: Profile): string {
  return profile.projectorFilename ?? profile.projector ?? '';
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
  [DRAFT_MODEL_SETTING_ID]: {
    id: DRAFT_MODEL_SETTING_ID,
    title: 'This model has no MTP heads',
    // The server said it could not build a draft context. Either the profile is
    // still asking for MTP, or it was fixed already and only needs reloading.
    description: ({ profile }) => {
      if (!hasMtpDraft(profile)) {
        return `${profile.name} is no longer asking the model for MTP heads, so there is nothing left to change here. Retry and it should load.`;
      }
      return `${profile.name} asks the model for its Multi-Token Prediction heads, and this model has none, so the server will not start. Turn MTP off here to load the model without speculative drafting, or pick a model published with MTP heads.`;
    },
    read: (profile) => hasMtpDraft(profile),
    write: (profile, value) => ({
      ...profile,
      specType: withMtpDraft(profile, value === true),
    }),
    render: (value, onChange) => (
      <MtpDraftSetting value={value === true} onChange={onChange} compact />
    ),
    // Draft strategies are launch arguments: the server has to be started again.
    requiresReload: true,
    unblocks: (value) => value === false,
  },
  [PROJECTOR_SETTING_ID]: {
    id: PROJECTOR_SETTING_ID,
    title: 'Model and projector do not match',
    description: ({ profile }) => {
      const projector = projectorNameOf(profile);
      if (!projector) {
        return `${profile.name} has no projector set, so there is nothing left to remove here. Retry and it should load.`;
      }
      return `${profile.name} loads ${projector} as its vision projector, and the server says that file was not made for this model. Remove it here to load the model as text only, or install the projector that belongs with it from the profile's Model settings.`;
    },
    read: (profile) => !!profile.projector,
    // Keeping it is a real answer, not a no-op: someone who knows the server is
    // wrong gets to say so, and the profile is left exactly as it was.
    write: (profile, value) =>
      value === false ? withoutProjector(profile) : { ...profile },
    render: (value, onChange, { profile }) => (
      <ProjectorSetting
        value={value === true}
        projectorName={projectorNameOf(profile)}
        onChange={onChange}
        compact
      />
    ),
    // The projector path is a launch argument, so the server starts again.
    requiresReload: true,
    unblocks: (value) => value === false,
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
