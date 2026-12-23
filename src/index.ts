/**
 * podio-reader - reads podio Frame files (EDM4hep, EDM4eic, any podio
 * datamodel; TTree or RNTuple backend) in the browser or in node through
 * JSROOT. Only the collections requested are read, and fetched bytes are
 * cached for the next entries (PodioFileOptions.cacheBytes).
 *
 *   const file = await PodioFile.open(fileOrUrl);
 *   const frame = await file.readFrame(0, { collections: ['MCParticles'] });
 *   const json = await file.readEventJson(0);   // edm4hep2json's event format
 */

export * from './podio-file.js';
export * from './frame.js';
export * from './json.js';
export * from './metadata.js';
export * from './layout.js';
export * from './datamodel.js';
export * from './version.js';
export * from './collection-id.js';
export * from './range-source.js';
export type { ReadCacheStats } from './read-cache.js';
export type { Dataset, RootSource, JsrootFile } from './backend.js';
export { normalizeTypeName } from './backend.js';
