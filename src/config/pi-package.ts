import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";

const packageName = "@earendil-works/pi-coding-agent";

function findFrom(base: string | URL): string | undefined {
  try {
    return findPackageJSON(packageName, base);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    return undefined;
  }
}

/** Resolves the locked development Pi or the host supplying the installed extension's peer. */
export function resolvePiPackageManifest(): string {
  const hostEntry = process.argv[1];
  const manifest = findFrom(import.meta.url) ?? (hostEntry ? findFrom(pathToFileURL(hostEntry)) : undefined);
  if (!manifest) throw new Error(`Cannot find the ${packageName} package manifest`);
  return manifest;
}
