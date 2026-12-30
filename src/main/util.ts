/* eslint import/prefer-default-export: off */
import { URL } from 'url';
import net from 'net';
import path from 'path';

// The renderer dev server port, shared with resolveHtmlPath below and mirrored
// by .erb/configs/webpack.config.renderer.dev.ts.
export const DEV_SERVER_PORT = Number(process.env.PORT) || 1212;

export function resolveHtmlPath(htmlFileName: string) {
  if (process.env.NODE_ENV === 'development') {
    const url = new URL(`http://localhost:${DEV_SERVER_PORT}`);
    url.pathname = htmlFileName;
    return url.href;
  }
  return `file://${path.resolve(__dirname, '../renderer/', htmlFileName)}`;
}

/**
 * Resolves true once the renderer dev server accepts connections.
 *
 * `npm start` boots Electron from the dev server's own `setupMiddlewares`, so
 * the main process usually reaches `loadURL` while webpack is still running its
 * first compile — and before the server has a listening socket at all. The load
 * then lands on a connection-refused error page, which fires `ready-to-show`
 * like any other document, so the window appears white and nothing ever
 * retries. A real dev-server boot takes well under a minute, and once the
 * socket is open a request is held until the first compile finishes, so waiting
 * for the port is enough to land on the app instead of the error page.
 */
export function waitForDevServer(
  port: number = DEV_SERVER_PORT,
  timeoutMs = 30000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const retryOrFail = () => {
        socket.destroy();
        if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, 250);
      };
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', retryOrFail);
      socket.setTimeout(1000, retryOrFail);
    };
    attempt();
  });
}
