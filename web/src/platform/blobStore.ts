/**
 * Where captured JPEGs live until they reach Storage.
 *
 * This replaces `expo-file-system`. The contract the sync engine needs is
 * small — does this image still exist, and give me its bytes — but the reason
 * it is a real file store rather than a map of object URLs is not.
 *
 * A `blob:` URL is scoped to the document that created it. Reload the page and
 * every outstanding one is revoked, so a capture queued at 9am and synced at
 * 11am after the phone locked and the tab was discarded would find its image
 * gone. The sync engine handles a missing image correctly — it abandons it and
 * still syncs the measurement — but it would be handling a failure this app
 * invented for itself. OPFS survives reloads, so the image is still there.
 *
 * ## Eviction is real and is not hidden
 *
 * OPFS is not permanent storage. Under storage pressure a browser may evict the
 * whole origin, and iOS additionally clears storage for sites that have not been
 * used in about seven days unless the app has been added to the home screen.
 * `requestPersistence` asks for the exemption, and `persisted()` reports whether
 * it was granted so the settings screen can say so plainly. It is not treated as
 * a fatal condition, because the outbox is designed around images going missing;
 * it is treated as something a grower is told rather than finds out.
 */

const DIR = 'captures';

/** A stored image is addressed by the capture's client uuid, nothing else. */
export function localUriFor(clientUuid: string): string {
  return `opfs:/${DIR}/${clientUuid}.jpg`;
}

function fileNameOf(uri: string): string {
  const name = uri.split('/').pop();
  if (!name) throw new Error(`not a capture uri: ${uri}`);
  return name;
}

async function dir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR, { create: true });
}

export async function writeBlob(clientUuid: string, data: Blob): Promise<string> {
  const d = await dir();
  const handle = await d.getFileHandle(`${clientUuid}.jpg`, { create: true });
  // createWritable truncates on open, so a retry after a partial write replaces
  // the fragment rather than appending to it.
  const w = await handle.createWritable();
  await w.write(data);
  await w.close();
  return localUriFor(clientUuid);
}

/**
 * Shaped like expo-file-system's `getInfoAsync` because the sync engine's
 * missing-file branch is written against that shape and is one of the few
 * branches in this codebase with a test per outcome. Keeping the shape keeps
 * the branch untouched.
 */
export async function blobInfo(uri: string): Promise<{ exists: boolean; size: number }> {
  try {
    const d = await dir();
    const handle = await d.getFileHandle(fileNameOf(uri));
    const file = await handle.getFile();
    // A zero-length file is not a file. It is what a write interrupted by the
    // process being killed leaves behind, and uploading it would put a valid
    // storage path on a capture whose image is nothing.
    return { exists: file.size > 0, size: file.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

export async function readBlob(uri: string): Promise<ArrayBuffer> {
  const d = await dir();
  const handle = await d.getFileHandle(fileNameOf(uri));
  const file = await handle.getFile();
  return file.arrayBuffer();
}

/** For the review screen: an `<img>`-able URL. Caller revokes. */
export async function objectUrl(uri: string): Promise<string> {
  const d = await dir();
  const handle = await d.getFileHandle(fileNameOf(uri));
  return URL.createObjectURL(await handle.getFile());
}

/**
 * Deleting is deliberately NOT done when a capture syncs.
 *
 * The obvious cleanup — image uploaded, so drop the local copy — throws away the
 * only copy the grower can look at while standing at the bench, in exchange for
 * space on a device that has plenty. Images are removed only when the grower
 * asks, from settings, after the queue is empty.
 */
export async function deleteBlob(uri: string): Promise<void> {
  try {
    const d = await dir();
    await d.removeEntry(fileNameOf(uri));
  } catch {
    // Already gone is the desired end state.
  }
}

export async function usageBytes(): Promise<{ used: number; quota: number } | null> {
  if (!navigator.storage?.estimate) return null;
  const e = await navigator.storage.estimate();
  return { used: e.usage ?? 0, quota: e.quota ?? 0 };
}

/**
 * Ask the browser not to evict this origin.
 *
 * Chrome grants it silently once the site is installed or sufficiently engaged;
 * Safari grants it on add-to-home-screen. Neither prompts, so calling this is
 * free — and calling it early matters, because the grant is what stands between
 * a week of unsynced captures and an empty database.
 */
export async function requestPersistence(): Promise<boolean> {
  if (!navigator.storage?.persist) return false;
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function persisted(): Promise<boolean> {
  if (!navigator.storage?.persisted) return false;
  try {
    return await navigator.storage.persisted();
  } catch {
    return false;
  }
}
