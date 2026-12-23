/**
 * Where one collection lives on disk: which column holds its `...Data` structs,
 * which hold the ObjectIDs of each relation and the values of each vector
 * member. podio has used two naming schemes for Frame files:
 *
 *   podio >= 0.16.99   `Coll`, `_Coll_<relation>`, `_Coll_<vectorMember>`, subset `Coll_objIdx`
 *   podio <  0.16.99   `Coll`, `Coll#<i>` (OneToMany then OneToOne, definition order),
 *                      `Coll_<i>` (vector members), subset `Coll#0`
 *
 * The definition stored in `EDMDefinitions` gives the relation and vector
 * member names. Without one (a datamodel that stored none, or a file without
 * metadata) the current scheme is inferred from the column names; whether an
 * inferred relation is OneToMany is settled at read time from the presence of
 * `<relation>_begin` in the data structs.
 */

import { DatatypeDef, DatamodelDefinition } from './datamodel.js';
import { CollectionInfo } from './metadata.js';
import { Version, isOlderThan } from './version.js';

export type CollectionKind = 'datatype' | 'link' | 'userdata' | 'subset';

export interface RelationLayout {
  readonly name: string;
  readonly column: string;
  /** true: OneToMany, false: OneToOne, undefined: decided at read time. */
  many: boolean | undefined;
  /** Target type from the definition, e.g. `edm4hep::MCParticle`. */
  readonly targetType?: string;
}

export interface VectorMemberLayout {
  readonly name: string;
  readonly column: string;
  readonly type?: string;
}

export interface CollectionLayout {
  readonly info: CollectionInfo;
  readonly kind: CollectionKind;
  /** Element type: `edm4hep::MCParticle`, `podio::Link<A,B>`, `float` for user data. */
  readonly valueType: string;
  /** Column with the data structs (or the user data values); for subsets the ObjectID column. */
  readonly dataColumn: string;
  readonly relations: RelationLayout[];
  readonly vectorMembers: VectorMemberLayout[];
  readonly definition?: DatatypeDef;
}

/** `edm4hep::MCParticleCollection` -> `edm4hep::MCParticle`; templates keep their arguments. */
export function valueTypeOf(collectionType: string): string {
  const link = collectionType.match(/^podio::LinkCollection(<.*>)?$/);
  if (link) return `podio::Link${link[1] ?? ''}`;
  const user = collectionType.match(/^podio::UserDataCollection<(.+)>$/);
  if (user) return user[1].trim();
  return collectionType.replace(/Collection$/, '');
}

export function kindOf(info: CollectionInfo): CollectionKind {
  if (info.isSubset) return 'subset';
  if (info.type.startsWith('podio::LinkCollection')) return 'link';
  if (info.type.startsWith('podio::UserDataCollection')) return 'userdata';
  return 'datatype';
}

/** Looks a datatype up in every datamodel of the file. */
export function findDatatype(
  datamodels: ReadonlyMap<string, DatamodelDefinition>,
  type: string,
): DatatypeDef | undefined {
  for (const model of datamodels.values()) {
    const def = model.datatypes.get(type);
    if (def) return def;
  }
  return undefined;
}

/**
 * Lays out every collection of one category.
 *
 * @param columns  the category's top-level columns (name -> normalised type)
 * @param version  podio version of the file; undefined means "current scheme"
 */
/**
 * A definition from another version of the datamodel would mislabel
 * relations silently: check that the branches it implies exist and, for
 * podio's index-based names, that it accounts for all of them.
 */
function checkDefinitionAgainstBranches(
  info: CollectionInfo,
  valueType: string,
  definition: DatatypeDef,
  columns: ReadonlyMap<string, string>,
  indexBased: boolean,
): void {
  if (!columns.has(info.name)) return; // collection not stored in this tree
  const relations = [...definition.oneToManyRelations, ...definition.oneToOneRelations];
  const expected = indexBased
    ? [...relations.map((_, i) => `${info.name}#${i}`), ...definition.vectorMembers.map((_, i) => `${info.name}_${i}`)]
    : [...relations, ...definition.vectorMembers].map(m => `_${info.name}_${m.name}`);
  const missing = expected.filter(c => !columns.has(c));
  const extra = indexBased
    ? [...columns.keys()].filter(c => c.startsWith(`${info.name}#`) && !expected.includes(c))
    : [];
  if (missing.length || extra.length) {
    throw new Error(
      `The definition of ${valueType} does not match the branches of '${info.name}'` +
        (missing.length ? `; missing: ${missing.join(', ')}` : '') +
        (extra.length ? `; not in the definition: ${extra.join(', ')}` : '') +
        ' - is it from another version of the datamodel?',
    );
  }
}

export function layoutCollections(
  infos: readonly CollectionInfo[],
  columns: ReadonlyMap<string, string>,
  datamodels: ReadonlyMap<string, DatamodelDefinition>,
  version: Version | undefined,
): CollectionLayout[] {
  const indexBased = version !== undefined && isOlderThan(version, 0, 16, 99);
  const names = infos.map(info => info.name);
  return infos.map(info => {
    const kind = kindOf(info);
    const valueType = valueTypeOf(info.type);
    const definition = kind === 'datatype' ? findDatatype(datamodels, valueType) : undefined;

    if (kind === 'subset') {
      return {
        info, kind, valueType, definition,
        dataColumn: indexBased ? `${info.name}#0` : `${info.name}_objIdx`,
        relations: [], vectorMembers: [],
      };
    }
    if (kind === 'userdata') {
      return { info, kind, valueType, definition, dataColumn: info.name, relations: [], vectorMembers: [] };
    }
    if (kind === 'link') {
      // podio::Link: one ObjectID per element in `_Coll_from` / `_Coll_to`
      const [from, to] = indexBased ? [`${info.name}#0`, `${info.name}#1`] : [`_${info.name}_from`, `_${info.name}_to`];
      return {
        info, kind, valueType, definition, dataColumn: info.name,
        relations: [
          { name: 'from', column: from, many: false },
          { name: 'to', column: to, many: false },
        ],
        vectorMembers: [],
      };
    }

    if (definition) {
      checkDefinitionAgainstBranches(info, valueType, definition, columns, indexBased);
      const ordered = [
        ...definition.oneToManyRelations.map(r => ({ def: r, many: true })),
        ...definition.oneToOneRelations.map(r => ({ def: r, many: false })),
      ];
      return {
        info, kind, valueType, definition, dataColumn: info.name,
        relations: ordered.map(({ def, many }, i) => ({
          name: def.name,
          column: indexBased ? `${info.name}#${i}` : `_${info.name}_${def.name}`,
          many,
          targetType: def.type,
        })),
        vectorMembers: definition.vectorMembers.map((def, i) => ({
          name: def.name,
          column: indexBased ? `${info.name}_${i}` : `_${info.name}_${def.name}`,
          type: def.type,
        })),
      };
    }

    if (indexBased) {
      throw new Error(
        `Collection '${info.name}' (${info.type}) is stored with podio's index-based branch names ` +
          `(file written by podio < 0.16.99) and the file holds no definition of ${valueType}: ` +
          `its relations cannot be named`,
      );
    }
    return inferLayout(info, kind, valueType, columns, names);
  });
}

/** Current-scheme layout from column names alone. */
function inferLayout(
  info: CollectionInfo,
  kind: CollectionKind,
  valueType: string,
  columns: ReadonlyMap<string, string>,
  allNames: readonly string[],
): CollectionLayout {
  const prefix = `_${info.name}_`;
  // another collection `${info.name}_x` owns columns `_${info.name}_x_...`
  const longer = allNames.filter(n => n !== info.name && n.startsWith(`${info.name}_`)).map(n => `_${n}_`);
  const relations: RelationLayout[] = [];
  const vectorMembers: VectorMemberLayout[] = [];
  for (const [column, type] of columns) {
    if (!column.startsWith(prefix) || longer.some(p => column.startsWith(p))) continue;
    const name = column.slice(prefix.length);
    if (/podio::ObjectID/.test(type)) relations.push({ name, column, many: undefined });
    else vectorMembers.push({ name, column, type: type.replace(/^vector<(.*)>$/, '$1') });
  }
  return { info, kind, valueType, dataColumn: info.name, relations, vectorMembers };
}
