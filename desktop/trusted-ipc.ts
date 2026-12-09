import { ipcMain } from 'electron';
import { assertTrustedDesktopSenderUrl } from './page-origin.ts';

export type DesktopIpcHandler = Parameters<typeof ipcMain.handle>[1];

export function trustedDesktopHandler(
  trustedOrigin: string,
  handler: DesktopIpcHandler,
): DesktopIpcHandler {
  return (event, ...args) => {
    assertTrustedDesktopSenderUrl(event.senderFrame?.url ?? '', trustedOrigin);
    return handler(event, ...args);
  };
}
