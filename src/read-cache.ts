/**
 * A byte cache under JSROOT's `readBuffer`.
 *
 * JSROOT reads each entry in its own pass and keeps nothing between passes.
 * Reading neighbouring entries therefore fetches the same TTree baskets or
 * RNTuple pages again - and for the columns of vectors, JSROOT 7.11/7.12
 * fetch every page of the cluster, whichever entry is wanted, so one RNTuple
 * entry can cost tens of MB. With the cache the bytes of a range are fetched
 * once per file; JSROOT still decompresses them on each read.
 */

/** JSROOT's `readBuffer`: one DataView for one range, an array for several. */
type ReadBuffer = (place: number[], filename?: string, progress?: unknown) => Promise<DataView | DataView[]>;

export interface ReadCacheStats {
  /** Ranges served from the cache / fetched. */
  hits: number;
  misses: number;
  /** Bytes the cache holds now. */
  bytes: number;
}

/**
 * Wraps `file.readBuffer` with an LRU cache of up to `maxBytes`; ranges
 * larger than a quarter of that are not kept. Callers get copies, so a
 * reader that changes its buffer cannot change the cache. Returns the
 * cache's statistics, updated as it is used.
 */
export function cacheReads(file: { readBuffer: ReadBuffer }, maxBytes: number): ReadCacheStats {
  const stats: ReadCacheStats = { hits: 0, misses: 0, bytes: 0 };
  if (!(maxBytes > 0)) return stats;
  const fetch = file.readBuffer.bind(file);
  const cache = new Map<string, ArrayBuffer>(); // insertion order = LRU order
  const copy = (buffer: ArrayBuffer) => new DataView(buffer.slice(0));

  const keep = (key: string, view: DataView) => {
    if (view.byteLength > maxBytes / 4) return;
    const buffer = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice().buffer;
    cache.set(key, buffer);
    stats.bytes += buffer.byteLength;
    for (const [oldest, old] of cache) {
      if (stats.bytes <= maxBytes) break;
      cache.delete(oldest);
      stats.bytes -= old.byteLength;
    }
  };

  file.readBuffer = async (place, filename, progress) => {
    // another file (TTree baskets in a friend file): not cached
    if (filename) return fetch(place, filename, progress);
    const keys: string[] = [];
    const missing: number[] = [];
    const result: Array<DataView | undefined> = [];
    for (let i = 0; i < place.length; i += 2) {
      const key = `${place[i]}:${place[i + 1]}`;
      keys.push(key);
      const hit = cache.get(key);
      if (hit === undefined) {
        missing.push(place[i], place[i + 1]);
        result.push(undefined);
        stats.misses++;
      } else {
        cache.delete(key); // most recently used last
        cache.set(key, hit);
        result.push(copy(hit));
        stats.hits++;
      }
    }
    if (missing.length > 0) {
      const fetched = await fetch(missing, filename, progress);
      const views = Array.isArray(fetched) ? fetched : [fetched];
      let next = 0;
      result.forEach((view, i) => {
        if (view !== undefined) return;
        const got = views[next++];
        keep(keys[i], got);
        result[i] = got;
      });
    }
    return place.length === 2 ? (result[0] as DataView) : (result as DataView[]);
  };
  return stats;
}
