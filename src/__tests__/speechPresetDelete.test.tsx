/**
 * Deleting a voice preset has to be possible.
 *
 * The delete button lives in the preset list, which is portalled onto the body
 * over the settings card; the confirmation is opened on top of it. A
 * confirmation that is painted *under* the list it came from cannot be clicked,
 * which is the bug these cases hold shut — once as the user goes through it, and
 * once as the stylesheet that decides it.
 *
 * jsdom does not paint, so the style case reads the stylesheets directly: what
 * broke was two files declaring `.confirm-dialog-overlay`, the later one winning
 * with a z-index below the pickers.
 */
import '@testing-library/jest-dom';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SpeechSettingsSection from '../renderer/components/speech/SpeechSettingsSection';
import type { AppSettings } from '../renderer/preload.d';
import type { SpeechPreset } from '../shared/speechTypes';

const PRESET: SpeechPreset = {
  id: 'p1',
  name: 'Fast',
  model: 'ggml-org/Qwen3-ASR-0.6B-GGUF/Qwen3-ASR-0.6B-Q8_0.gguf',
};

const saved: Array<Record<string, unknown>> = [];

function settingsWith(presets: SpeechPreset[]): AppSettings {
  return {
    modelsDirectory: 'C:/models',
    speech: { presets, activePresetId: presets[0]?.id ?? null },
  } as AppSettings;
}

function openPickerAndAskForDeletion() {
  render(
    <SpeechSettingsSection
      settings={settingsWith([PRESET])}
      setSettings={() => undefined}
      triggerSave={(overrides) => saved.push(overrides)}
    />,
  );

  fireEvent.click(screen.getByTitle('Choose the voice input preset'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete Fast' }));
}

beforeEach(() => {
  saved.length = 0;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getSpeechStatus: () => Promise.resolve({ state: 'off' }),
    getSpeechGpuDefault: () => Promise.resolve({ gpuLayers: 0 }),
    getSpeechLog: () => Promise.resolve(''),
  };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('deleting a preset from Settings → Voice Input', () => {
  it('puts the confirmation over the preset list it was opened from', async () => {
    openPickerAndAskForDeletion();

    const confirm = await screen.findByRole('dialog', {
      name: 'Delete preset',
    });
    // Both overlays are children of the body, which is the only way one can
    // paint over the other: a dialog left inside the settings card competes
    // inside that card's stacking context and loses to the list.
    const confirmLayer = confirm.parentElement;
    const picker = screen.getByRole('dialog', {
      name: 'Select a voice preset',
    });
    expect(confirmLayer?.parentElement).toBe(document.body);
    expect(picker.parentElement).toBe(document.body);
  });

  it('deletes the preset once the confirmation is accepted', async () => {
    openPickerAndAskForDeletion();

    fireEvent.click(await screen.findByRole('button', { name: /^Delete$/ }));

    await waitFor(() => expect(saved).toHaveLength(1));
    const speech = saved[0].speech as { presets: SpeechPreset[] };
    expect(speech.presets).toEqual([]);
    expect(
      screen.queryByRole('dialog', { name: 'Delete preset' }),
    ).not.toBeInTheDocument();
    // The list stays open, which is where a user expects to be after removing
    // one of several presets.
    expect(
      screen.getByRole('dialog', { name: 'Select a voice preset' }),
    ).toBeInTheDocument();
  });

  it('keeps the preset when the confirmation is refused', async () => {
    openPickerAndAskForDeletion();

    fireEvent.click(await screen.findByRole('button', { name: /^Cancel$/ }));

    expect(saved).toEqual([]);
    expect(
      screen.getByRole('dialog', { name: 'Select a voice preset' }),
    ).toBeInTheDocument();
    // Still in the library, listed with its delete button.
    expect(
      screen.getByRole('button', { name: 'Delete Fast' }),
    ).toBeInTheDocument();
  });
});

/** Every stylesheet under the renderer, so a stray duplicate is found wherever
 *  it hides. */
function stylesheets(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return stylesheets(path);
    return entry.name.endsWith('.css') ? [path] : [];
  });
}

/** The z-index a selector is given, once per rule that sets one. */
function zIndexOf(selector: string): { file: string; z: number }[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rule = new RegExp(`^\\s*${escaped}\\s*\\{([^[}]*)\\}`, 'gm');
  return stylesheets(join(__dirname, '..', 'renderer')).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    return Array.from(text.matchAll(rule)).flatMap((match) => {
      const z = /z-index:\s*(-?\d+)/.exec(match[1]);
      return z ? [{ file, z: Number(z[1]) }] : [];
    });
  });
}

describe('the sheet that decides which window is on top', () => {
  const rendererRoot = join(__dirname, '..', 'renderer');

  it('finds the renderer stylesheets', () => {
    expect(existsSync(join(rendererRoot, 'components', 'styles'))).toBe(true);
    expect(stylesheets(rendererRoot).length).toBeGreaterThan(20);
  });

  it('styles the confirmation overlay in exactly one place', () => {
    const owners = zIndexOf('.confirm-dialog-overlay');
    expect(owners).toHaveLength(1);
    expect(owners[0].file).toContain(join('components', 'styles'));
  });

  it('raises it above the voice preset list', () => {
    const confirm = zIndexOf('.confirm-dialog-overlay')[0];
    const picker = zIndexOf('.psm-overlay')[0];
    expect(confirm).toBeDefined();
    expect(picker).toBeDefined();
    expect(confirm.z).toBeGreaterThan(picker.z);
  });
});
