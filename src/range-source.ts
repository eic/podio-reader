/**
 * Reading a ROOT file through any transport that can return byte ranges.
 *
 * Local paths, `File`/`Blob` objects and http(s) URLs need nothing extra:
 * pass them straight to `PodioFile.open`. For anything else - an XRootD
 * gateway, a cache, an authenticated fetch, a test that counts the bytes it
 * serves - describe the file with `RangeSourceOptions` and open the result of
 * `rangeSource`.
 */

import { FileProxy } from 'jsroot/io';
import type { RootSource } from './backend.js';

/** A contiguous piece of the file. */
export interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

export interface RangeSourceOptions {
  /** A name for messages; its extension does not matter. */
  readonly name: string;
  /** File size in bytes: JSROOT locates the file header and keys from the end. */
  readonly size: number;
  /**
   * Returns the bytes of every requested range, in request order. JSROOT asks
   * for all the baskets or pages one read needs in a single call, so a
   * transport that supports multi-range requests can serve them in one round
   * trip.
   */
  fetchRanges(ranges: readonly ByteRange[]): Promise<ReadonlyArray<ArrayBuffer | ArrayBufferView>>;
  /** Called when JSROOT closes the file. */
  close?(): void;
}

function asDataView(bytes: ArrayBuffer | ArrayBufferView, range: ByteRange): DataView {
  const view = ArrayBuffer.isView(bytes)
    ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new DataView(bytes);
  if (view.byteLength !== range.length) {
    throw new Error(`range ${range.offset}+${range.length}: got ${view.byteLength} bytes`);
  }
  return view;
}

/** A `RootSource` for `PodioFile.open` that reads through `options.fetchRanges`. */
export function rangeSource(options: RangeSourceOptions): RootSource {
  const fetchViews = async (ranges: ByteRange[]): Promise<DataView[]> => {
    const parts = await options.fetchRanges(ranges);
    if (parts.length !== ranges.length) {
      throw new Error(`fetchRanges returned ${parts.length} parts for ${ranges.length} ranges`);
    }
    return ranges.map((range, i) => asDataView(parts[i], range));
  };

  // JSROOT recognises a custom transport by `instanceof FileProxy`. It calls
  // readBuffers (when present) with a flat [offset, length, offset, ...] list.
  class RangeFileProxy extends FileProxy {
    async openFile(): Promise<boolean> {
      return true;
    }
    getFileName(): string {
      return options.name;
    }
    getFileSize(): number {
      return options.size;
    }
    async readBuffer(offset: number, length: number): Promise<DataView> {
      return (await fetchViews([{ offset, length }]))[0];
    }
    async readBuffers(flat: number[]): Promise<DataView[]> {
      const ranges: ByteRange[] = [];
      for (let i = 0; i + 1 < flat.length; i += 2) ranges.push({ offset: flat[i], length: flat[i + 1] });
      return fetchViews(ranges);
    }
    closeFile(): void {
      options.close?.();
    }
  }
  return new RangeFileProxy();
}
