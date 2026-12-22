import type { Profile } from '../../renderer/types/profile';
import type { SynSpeechPresetRecord } from '../../renderer/utils/synprofile';
import { parseSynProfileCollection } from '../../renderer/utils/synprofile';
import type { SpeechPreset } from '../../shared/speechTypes';
import manifestJson from './manifest.json';
import generalChatbot from './general-chatbot.synprofile';

export interface SetupProfileOption {
  id: string;
  name: string;
  description: string;
  recommended?: boolean;
  tier: string;
  modelName: string;
  profileId: string;
}

export interface SetupProfileCategory {
  id: string;
  name: string;
  description: string;
  options: SetupProfileOption[];
}

export interface SetupProfileManifest {
  categories: SetupProfileCategory[];
  professions: Record<string, string[]>;
}

export const SETUP_PROFILE_MANIFEST = manifestJson as SetupProfileManifest;

const collections = [generalChatbot].map((collection) =>
  parseSynProfileCollection(collection),
);

const records = collections.flatMap((collection) => collection.profiles);

export const SETUP_PROFILES: Profile[] = records.map(
  (record) => record.profile,
);

export const SETUP_PROFILES_BY_ID = new Map(
  SETUP_PROFILES.map((profile) => [profile.id, profile]),
);

export const SETUP_DOWNLOADS_BY_ID = new Map(
  records.map((record) => [record.profile.id, record.downloads]),
);

/** Voice presets carried by the bundled collections. A bundled profile that
 *  names one in `speechPresetId` gets it seeded into settings when onboarding
 *  finishes, so the voice setup travels with the profile. */
export const SETUP_PRESET_RECORDS: SynSpeechPresetRecord[] =
  collections.flatMap((collection) => collection.presets ?? []);

export const SETUP_PRESETS: SpeechPreset[] = SETUP_PRESET_RECORDS.map(
  (record) => record.preset,
);

export const SETUP_PRESETS_BY_ID = new Map(
  SETUP_PRESETS.map((preset) => [preset.id, preset]),
);
