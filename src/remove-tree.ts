/**
 * Options to delete a directory the engine has worked in. On Windows a file
 * somebody holds open cannot be deleted, and a virus scanner can hold one for a
 * moment after the engine closed it, so `rm` tries again there.
 */
export const REMOVE_TREE = {
  recursive: true,
  force: true,
  ...(process.platform === 'win32' ? { maxRetries: 10, retryDelay: 50 } : {}),
}
