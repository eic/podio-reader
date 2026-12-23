/**
 * The files podio and EDM4hep test their own readers with (podio's example
 * datamodel from v00-16 on; EDM4hep 0.99.x example files, TTree and
 * RNTuple). `npm run fetch-official-test-files` downloads them; without them
 * these specs skip. There is no reference JSON for them, so every frame of
 * every category is read and checked for consistency.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ObjectID } from './frame.js';
import { bigintReplacer } from './json.js';
import { PodioFile } from './podio-file.js';

const DATA = resolve(import.meta.dirname, '..', 'test-data');
const DIR = resolve(DATA, 'official');
const listed: Array<{ name: string }> = JSON.parse(readFileSync(resolve(DATA, 'official-files.json'), 'utf8')).files;
const present = listed.map(f => f.name).filter(name => existsSync(resolve(DIR, name)));

const isObjectID = (v: unknown): v is ObjectID =>
  !!v && typeof v === 'object' && 'collectionID' in v && 'index' in v;

describe.skipIf(present.length === 0)('official podio and EDM4hep test files', () => {
  it.each(present)('%s: every frame reads and is consistent', async name => {
    const warnings: string[] = [];
    const file = await PodioFile.open(resolve(DIR, name), { onWarning: w => warnings.push(w) });
    expect(file.metadata.hasMetadata).toBe(true);
    expect(file.categories).toContain('events');

    for (const category of file.categories) {
      const infos = file.collections(category);
      const ids = new Set(infos.map(c => c.id));
      const entries = await file.entries(category);
      if (category === 'events') expect(entries).toBeGreaterThan(0);

      for (let entry = 0; entry < entries; entry++) {
        const frame = await file.readFrame(entry, { category });
        expect([...frame.collections.keys()].sort()).toEqual(infos.map(c => c.name).sort());

        for (const collection of frame.collections.values()) {
          const where = `${category}[${entry}].${collection.name}`;
          if (collection.isSubset) {
            for (const id of collection.elements as ObjectID[]) {
              expect(frame.resolve(id) ?? !ids.has(id.collectionID), `${where} subset`).toBeTruthy();
            }
            continue;
          }
          for (const relation of collection.relations) {
            for (const element of collection.elements as Record<string, unknown>[]) {
              const value = element[relation.name];
              const targets = Array.isArray(value) ? value : [value];
              if (relation.many) expect(Array.isArray(value), `${where}.${relation.name}`).toBe(true);
              for (const id of targets) {
                expect(isObjectID(id), `${where}.${relation.name}`).toBe(true);
                const unset = id.collectionID === 0 || id.index < 0;
                const outside = !ids.has(id.collectionID); // collection not written in this frame
                expect(unset || outside || frame.resolve(id) !== undefined, `${where}.${relation.name}`).toBe(true);
              }
            }
          }
          for (const member of collection.vectorMembers) {
            for (const element of collection.elements as Record<string, unknown>[]) {
              expect(Array.isArray(element[member]), `${where}.${member}`).toBe(true);
            }
          }
        }
        if (category === 'events') {
          const json = await file.readEventJson(entry);
          expect(() => JSON.stringify(json, bigintReplacer)).not.toThrow();
        }
      }
    }
  });
});
