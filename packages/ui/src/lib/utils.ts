import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { isTextPath } from '@pi/types';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Retained name for callers that predate the shared classifier: anything the
 * agent's text tools can read is editable. The UI no longer keeps its own
 * extension lists — they drifted from the core's binary set (SVG was the
 * visible symptom).
 */
export function isTextEditableFile(filePath: string): boolean {
  return isTextPath(filePath);
}

/** Open a file with the system's default application */
export function openWithSystemApp(filePath: string, workspaceId?: string): void {
  const electronAPI = (window as unknown as { electronAPI?: { shell?: { openPath: (p: string) => Promise<void> } } }).electronAPI;
  if (electronAPI?.shell?.openPath) {
    electronAPI.shell.openPath(filePath).catch((err) => {
      console.error('Failed to open file:', err);
    });
  } else {
    // Web fallback: download via API, browser will prompt to open with system app
    const url = `/api/file/download?path=${encodeURIComponent(filePath)}`;
    const finalUrl = workspaceId ? `${url}&workspaceId=${encodeURIComponent(workspaceId)}` : url;
    const a = document.createElement('a');
    a.href = finalUrl;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }
}
