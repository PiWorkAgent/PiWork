/** Channel + world names shared by the main process and the engine preload. */

/** main → frame preload: { id, code } to run in the isolated helpers world. */
export const ENGINE_EXEC_CHANNEL = 'pi:engine:exec';
/** frame preload → main: { id, ok, value?, error? }. */
export const ENGINE_REPLY_CHANNEL = 'pi:engine:reply';
/** Isolated world id that holds the automation helpers (per frame). */
export const ENGINE_HELPERS_WORLD = 1001;
