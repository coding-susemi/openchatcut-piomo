import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron';
import { AGENT_IMPORT_ROOTS_KEY, importAgentPathsWithGrant } from '../server/local-path-import.ts';
import { getKey, setKeys } from '../server/keystore.ts';
import { AGENT_PATH_IMPORT_CHANNEL } from '../shared/directory-import.ts';
import { trustedDesktopHandler } from './trusted-ipc.ts';

function agentImportPickerDefaultPath(requestedPath: string): string {
  try {
    return existsSync(requestedPath) && statSync(requestedPath).isDirectory()
      ? requestedPath
      : dirname(requestedPath);
  } catch {
    return dirname(requestedPath);
  }
}

export function installAgentPathImportIpc(trustedOrigin: string): void {
  ipcMain.handle(AGENT_PATH_IMPORT_CHANNEL, trustedDesktopHandler(trustedOrigin, async (event, request: unknown) => {
    const value = request as { paths?: unknown; projectId?: unknown; knownHashes?: unknown };
    const paths = Array.isArray(value?.paths)
      ? value.paths.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length < 4096)
      : [];
    const knownHashes = Array.isArray(value?.knownHashes)
      ? value.knownHashes.filter((entry): entry is string => typeof entry === 'string' && entry.length <= 128)
      : [];
    if (!paths.length || paths.length > 100 || paths.length !== (value.paths as unknown[]).length
      || typeof value?.projectId !== 'string') {
      throw new Error('invalid agent path import request');
    }
    return importAgentPathsWithGrant({ paths, projectId: value.projectId, knownHashes }, {
      chooseRoot: async (requestedPath) => {
        const parent = BrowserWindow.fromWebContents(event.sender);
        const options: OpenDialogOptions = {
          title: '选择允许 Agent 访问的素材文件夹',
          defaultPath: agentImportPickerDefaultPath(requestedPath),
          properties: ['openDirectory'],
        };
        const selected = parent
          ? await dialog.showOpenDialog(parent, options)
          : await dialog.showOpenDialog(options);
        return selected.canceled ? null : (selected.filePaths[0] ?? null);
      },
      readRoots: () => getKey(AGENT_IMPORT_ROOTS_KEY as never),
      writeRoots: (roots) => setKeys({ [AGENT_IMPORT_ROOTS_KEY]: roots }),
    });
  }));
}
