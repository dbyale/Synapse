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

type Listener = (...args: any[]) => void;

function makeWindow() {
  const webContentsListeners: Record<string, Listener> = {};
  const windowListeners: Record<string, Listener> = {};
  const webContents = {
    on: jest.fn((event: string, listener: Listener) => {
      webContentsListeners[event] = listener;
    }),
  };
  const win = {
    webContents,
    on: jest.fn((event: string, listener: Listener) => {
      windowListeners[event] = listener;
    }),
    isDestroyed: jest.fn(() => false),
  };
  return { win, webContentsListeners, windowListeners };
}

function inputEvent(type: string, overrides: Record<string, unknown> = {}) {
  return {
    type,
    key: 'Alt',
    code: 'AltLeft',
    isAutoRepeat: false,
    isComposing: false,
    shift: false,
    control: false,
    alt: type === 'keyDown',
    meta: false,
    location: 1,
    modifiers: [],
    ...overrides,
  };
}

describe('frameless application menu popup', () => {
  function setup() {
    const { win, webContentsListeners, windowListeners } = makeWindow();
    const builder = new MenuBuilder(win as any);
    const menu = builder.buildMenu() as unknown as {
      popup: jest.Mock;
      items: Array<{ label?: string }>;
    };
    builder.setupFramelessAltMenu();
    const send = (
      type: string,
      overrides: Record<string, unknown> = {},
    ): { prevented: boolean } => {
      const event = { preventDefault: jest.fn() };
      webContentsListeners['before-input-event'](
        event,
        inputEvent(type, overrides),
      );
      return { prevented: event.preventDefault.mock.calls.length > 0 };
    };
    return { win, builder, menu, send, windowListeners };
  }

  it('opens the application menu on a single Alt tap in the old menu-bar corner', () => {
    const { win, menu, send } = setup();

    // Regression: cancelling the bare Alt keyDown makes Windows swallow the
    // matching keyUp, so the gesture must let both through.
    expect(send('keyDown').prevented).toBe(false);
    expect(menu.popup).not.toHaveBeenCalled();
    expect(send('keyUp').prevented).toBe(false);

    expect(menu.popup).toHaveBeenCalledTimes(1);
    expect(menu.popup).toHaveBeenCalledWith({
      window: win,
      x: 0,
      y: 0,
    });
  });

  it('treats held Alt as one tap and ignores auto-repeat', () => {
    const { menu, send } = setup();

    send('keyDown');
    send('keyDown', { isAutoRepeat: true });
    send('keyUp');

    expect(menu.popup).toHaveBeenCalledTimes(1);
  });

  it('does not open on Alt chords or AltGr', () => {
    const { menu, send } = setup();

    send('keyDown');
    send('keyDown', { key: 'f', code: 'KeyF', alt: true });
    send('keyUp', { key: 'f', code: 'KeyF', alt: true });
    send('keyUp');
    expect(menu.popup).not.toHaveBeenCalled();

    send('keyDown', { key: 'AltGraph', code: 'AltRight', control: true });
    send('keyUp', { key: 'AltGraph', code: 'AltRight', control: true });
    send('keyUp');
    expect(menu.popup).not.toHaveBeenCalled();
  });

  it('does not open when the window loses focus while Alt is held', () => {
    const { menu, send, windowListeners } = setup();

    send('keyDown');
    windowListeners.blur();
    send('keyUp');

    expect(menu.popup).not.toHaveBeenCalled();
  });

  it('skips the popup when the window is already gone', () => {
    const { win, builder, menu } = setup();
    win.isDestroyed.mockReturnValue(true);

    builder.popupMenu();

    expect(menu.popup).not.toHaveBeenCalled();
  });
});
