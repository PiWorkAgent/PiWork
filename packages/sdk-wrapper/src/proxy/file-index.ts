import type { Transport } from '../transport/base.js';
import type { FileIndexService } from '../services/file-index.js';

export function createProxyFileIndexService(transport: Transport): FileIndexService {
  return {
    async getSettings() {
      return transport.request('fileIndex.getSettings') as ReturnType<FileIndexService['getSettings']>;
    },
    async setSettings(settings) {
      return transport.request('fileIndex.setSettings', { settings }) as ReturnType<
        FileIndexService['setSettings']
      >;
    },
    async status() {
      return transport.request('fileIndex.status') as ReturnType<FileIndexService['status']>;
    },
    async reindex() {
      return transport.request('fileIndex.reindex') as ReturnType<FileIndexService['reindex']>;
    },
    async testEmbedding(input) {
      return transport.request('fileIndex.testEmbedding', input) as ReturnType<
        FileIndexService['testEmbedding']
      >;
    },
  };
}
