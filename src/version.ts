/**
 * This Worker's version, the same as package.json's. Raise both with every
 * change to src/ or the dependencies: Lightsage compares it with the newest
 * one to tell a site's owner when their copy is behind.
 */
export const WORKER_VERSION = "2.2.0";
export const VERSION_HEADER = "x-lightsage-worker";
