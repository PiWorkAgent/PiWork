/**
 * The one text/binary classification the host and the agent share.
 *
 * `read` returns utf-8 for anything not listed here and base64 for anything
 * that is, so this set *is* the "can grep/edit operate on it" boundary. The
 * UI used to keep its own extension lists for routing; they drifted (SVG was
 * "previewable" in the UI but binary to the agent), which is why the file tree
 * and the viewer disagreed about what could be edited.
 */
export const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  // Images
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.svg', '.tiff', '.tif',
  '.avif', '.heic', '.heif',
  // Documents
  '.pdf',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  // Archives
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.7z', '.rar',
  // Audio
  '.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus',
  // Video
  '.mp4', '.avi', '.mov', '.wmv', '.mkv', '.webm', '.m4v', '.ogv', '.3gp', '.flv',
  // Fonts
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  // Executables / bytecode
  '.exe', '.dll', '.so', '.dylib', '.wasm', '.class', '.jar',
  '.pyc', '.pyo', '.pyd', '.o', '.a', '.obj', '.lib',
  // Opaque data
  '.bin', '.dat', '.db', '.sqlite', '.sqlite3',
  // Design files
  '.psd', '.sketch', '.ai', '.eps',
]);

/**
 * Whether the agent's text tools can operate on this path.
 *
 * Extension-based, exactly like the file service. Dotfiles (`.gitignore`) and
 * extensionless files (Makefile) are text; a leading dot alone is not an
 * extension.
 */
export function isTextPath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  const name = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  return !BINARY_EXTENSIONS.has(ext);
}
