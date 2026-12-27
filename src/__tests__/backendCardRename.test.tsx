import { fireEvent, render, screen } from '@testing-library/react';
import BackendCard, {
  type BackendCardActions,
  type BackendCardView,
} from '../renderer/components/backend/backendCard';
import type { BackendDownload, InstalledBackend } from '../renderer/preload.d';

// Renaming belongs to compiled installs only: their label is a record Synapse
// wrote (marker + settings), while a downloaded target's name is the release's
// own. These tests check the affordance follows that line, and that committing
// hands the card's own folder — never a name typed into some other slot.
describe('backend card rename', () => {
  const renames: Array<[string, string]> = [];

  const actions: BackendCardActions = {
    onDownload: () => undefined,
    onUninstall: () => undefined,
    onRename: (download, installed, label) => {
      renames.push([installed.folder, label]);
    },
  };

  const viewFor = (folder: string, label: string): BackendCardView => {
    const download: BackendDownload = {
      id: folder,
      label,
      sublabel: folder,
      icon: 'vulkan',
      url: '',
      folder,
      files: [],
      recommended: false,
    };
    const installed: InstalledBackend = {
      folder,
      id: folder,
      label,
      llamaVersion: 'b13368',
      updateState: 'current',
      hasServer: true,
      hasFitParams: true,
      hasSplit: true,
      synapseInstalled: true,
      exists: true,
      tracked: true,
      selected: false,
    };
    return { download, installed, pinnedVersion: 'b13368' };
  };

  beforeEach(() => {
    renames.length = 0;
  });

  it('renames a compiled install from the pencil, keeping its folder', () => {
    render(
      <BackendCard
        view={viewFor('source-b13368', 'llama.cpp b13368 (Vulkan)')}
        actions={actions}
      />,
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Rename llama.cpp b13368 (Vulkan)' }),
    );
    const input = screen.getByLabelText(
      'New name for llama.cpp b13368 (Vulkan)',
    ) as HTMLInputElement;
    // The editor starts with the current name so editing is a patch, not a
    // blank box to retype.
    expect(input.value).toBe('llama.cpp b13368 (Vulkan)');
    fireEvent.change(input, { target: { value: '  My CUDA build  ' } });
    fireEvent.submit(input.closest('form')!);
    expect(renames).toEqual([['source-b13368', 'My CUDA build']]);
    // Committed: the card is back to its title (with the new label applied by
    // the refreshed inventory, which this unit does not own).
    expect(
      screen.queryByLabelText('New name for llama.cpp b13368 (Vulkan)'),
    ).toBeNull();
  });

  it('offers no pencil for a downloaded target', () => {
    render(
      <BackendCard
        view={viewFor('llama-b13368-bin-win-cuda-12.4-x64', 'NVIDIA CUDA 12.4')}
        actions={actions}
      />,
    );
    expect(screen.queryByRole('button', { name: /^Rename / })).toBeNull();
    expect(screen.getByText('NVIDIA CUDA 12.4')).toBeTruthy();
  });

  it('drops a rename that changes nothing', () => {
    render(
      <BackendCard
        view={viewFor('source-b13368-2', 'llama.cpp b13368 (CUDA) #2')}
        actions={actions}
      />,
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Rename llama.cpp b13368 (CUDA) #2' }),
    );
    const input = screen.getByLabelText(
      'New name for llama.cpp b13368 (CUDA) #2',
    );
    fireEvent.change(input, {
      target: { value: 'llama.cpp b13368 (CUDA) #2' },
    });
    fireEvent.submit(input.closest('form')!);
    expect(renames).toEqual([]);
  });

  it('cancels the editor without touching the install', () => {
    render(
      <BackendCard
        view={viewFor('source-b13368', 'llama.cpp b13368 (Vulkan)')}
        actions={actions}
      />,
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Rename llama.cpp b13368 (Vulkan)' }),
    );
    const input = screen.getByLabelText(
      'New name for llama.cpp b13368 (Vulkan)',
    );
    fireEvent.change(input, { target: { value: 'discarded' } });
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Cancel renaming llama.cpp b13368 (Vulkan)',
      }),
    );
    expect(renames).toEqual([]);
    expect(screen.queryByLabelText('New name for')).toBeNull();
    expect(screen.getByText('llama.cpp b13368 (Vulkan)')).toBeTruthy();
  });

  it('is silent about renaming when the surface offers no action', () => {
    // Onboarding passes this shape: cards there can install and remove, but
    // the rename editor is a settings-surface thing.
    const withoutRename: BackendCardActions = {
      onDownload: () => undefined,
      onUninstall: () => undefined,
    };
    render(
      <BackendCard
        view={viewFor('source-b13368', 'llama.cpp b13368 (Vulkan)')}
        actions={withoutRename}
      />,
    );
    expect(screen.queryByRole('button', { name: /^Rename / })).toBeNull();
  });
});
