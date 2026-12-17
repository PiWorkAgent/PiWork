import { ipcMain } from 'electron';
import type { DownloadSourceState, ProxyState } from '@pi/types';
import type { ProxyService } from './proxy';
import type { DownloadSourceService } from './download-source';

export function registerProxyIpc(service: ProxyService): void {
  ipcMain.handle('pi:proxy:get', (): ProxyState => service.state());
  ipcMain.handle('pi:proxy:set', (_event, patch: unknown): Promise<ProxyState> =>
    service.update(patch),
  );
}

export function registerDownloadSourceIpc(service: DownloadSourceService): void {
  ipcMain.handle('pi:download-source:get', (): DownloadSourceState => service.state());
  ipcMain.handle('pi:download-source:set', (_event, patch: unknown): DownloadSourceState =>
    service.update(patch),
  );
}
