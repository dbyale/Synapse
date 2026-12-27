import MenuBuilder from '../main/menu';

jest.mock('electron', () => ({
  app: { quit: jest.fn() },
  shell: { openExternal: jest.fn() },
  Menu: {
    buildFromTemplate: jest.fn((template: unknown[]) => ({
      items: template,
      popup: jest.fn(),
      getMenuItemById: jest.fn(() => null),
    })),
    setApplicationMenu: jest.fn(),
  },
}));

function makeBuilder(isDev: boolean) {
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const win = {
    webContents: {
      send: jest.fn((channel: string, ...args: unknown[]) =>
        sent.push({ channel, args }),
      ),
      on: jest.fn(),
    },
    on: jest.fn(),
    isDestroyed: () => false,
  };
  const builder = new MenuBuilder(win as any);
  builder.isDev = isDev;
  return { builder, sent };
}

describe('Developer menu ▸ Compile llama.cpp', () => {
  it('is hidden entirely outside dev runs', () => {
    const { builder } = makeBuilder(false);
    expect(builder.buildDeveloperTemplate()).toBeNull();
  });

  it('sits below the onboarding entries and only opens the modal', () => {
    const { builder, sent } = makeBuilder(true);
    const template = builder.buildDeveloperTemplate();
    expect(template).not.toBeNull();
    const items = (template as any).submenu;
    const labels = items
      .filter((item: any) => item.label)
      .map((item: any) => item.label);
    expect(labels).toEqual([
      'Restart Onboarding',
      'Cancel Onboarding',
      'Compile llama.cpp…',
    ]);

    // The menu is a door, not the experience: the click just sends the event;
    // everything after it lives in the renderer modal and main-process IPC.
    items[3].click();
    expect(sent).toEqual([{ channel: 'developer:compile-backend', args: [] }]);
  });
});
