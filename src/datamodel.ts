/**
 * podio datamodel definitions as stored in a file's `EDMDefinitions` metadata:
 * one JSON document per datamodel, the YAML definition in JSON form. A reader
 * needs it for three things:
 *   - which `X_begin`/`X_end` members of a `...Data` struct belong to a
 *     relation or vector member (and must be replaced by the actual values),
 *   - the relation order of index-based files (podio < 0.16.99, `Coll#N`),
 *   - telling OneToOne relations from OneToMany ones.
 *
 * Datamodels that store no definition still read: `inferLayout` in layout.ts
 * derives the same facts from the branch names of current-format files.
 */

/** One member, vector member or relation of a datatype. */
export interface MemberDef {
  /** C++ type as written in the definition, e.g. `std::array<float, 6>`. */
  readonly type: string;
  readonly name: string;
  /** Unit in square brackets in the definition, e.g. `mm`. */
  readonly unit?: string;
  readonly description?: string;
}

/** What the reader needs to know about one datatype. */
export interface DatatypeDef {
  readonly members: readonly MemberDef[];
  readonly vectorMembers: readonly MemberDef[];
  readonly oneToManyRelations: readonly MemberDef[];
  readonly oneToOneRelations: readonly MemberDef[];
}

/** A link type of a datamodel (podio >= 1.1 `links:` section). */
export interface LinkDef {
  readonly from: string;
  readonly to: string;
}

/** One datamodel of a file, e.g. edm4hep or edm4eic. */
export interface DatamodelDefinition {
  readonly name: string;
  readonly schemaVersion?: number;
  /** Fully qualified datatype name -> layout, e.g. `edm4hep::MCParticle`. */
  readonly datatypes: ReadonlyMap<string, DatatypeDef>;
  readonly components: ReadonlyMap<string, { readonly members: readonly MemberDef[] }>;
  readonly links: ReadonlyMap<string, LinkDef>;
  /** The parsed definition document as stored in the file. */
  readonly raw: unknown;
}

/**
 * Parses one member string of a podio definition:
 * `type name{default} [unit] // description` (default, unit and description
 * are optional; the unit may follow the name without a space).
 */
export function parseMember(text: string): MemberDef {
  let rest = text;
  let description: string | undefined;
  const comment = rest.indexOf('//');
  if (comment >= 0) {
    description = rest.slice(comment + 2).trim() || undefined;
    rest = rest.slice(0, comment);
  }
  let unit: string | undefined;
  rest = rest.replace(/\[([^\]]*)\]\s*$/, (_, u: string) => {
    unit = u.trim() || undefined;
    return '';
  });
  // default value initialiser: `name{9}`
  rest = rest.replace(/\{[^}]*\}\s*$/, '').trim();
  const match = rest.match(/^(.*?)\s*([A-Za-z_]\w*)$/s);
  if (!match || !match[1]) {
    throw new Error(`Cannot parse podio member definition '${text}'`);
  }
  return { type: match[1].trim(), name: match[2], unit, description };
}

function members(list: unknown): MemberDef[] {
  return Array.isArray(list) ? list.map(item => parseMember(String(item))) : [];
}

/** Parses one `EDMDefinitions` entry (name and JSON text). */
export function parseDatamodelDefinition(name: string, json: string): DatamodelDefinition {
  const raw = JSON.parse(json) as Record<string, unknown>;
  const datatypes = new Map<string, DatatypeDef>();
  for (const [type, def] of Object.entries((raw['datatypes'] ?? {}) as Record<string, Record<string, unknown>>)) {
    datatypes.set(type, {
      members: members(def['Members']),
      vectorMembers: members(def['VectorMembers']),
      oneToManyRelations: members(def['OneToManyRelations']),
      oneToOneRelations: members(def['OneToOneRelations']),
    });
  }
  const components = new Map<string, { members: MemberDef[] }>();
  for (const [type, def] of Object.entries((raw['components'] ?? {}) as Record<string, Record<string, unknown>>)) {
    components.set(type, { members: members(def['Members']) });
  }
  const links = new Map<string, LinkDef>();
  for (const [type, def] of Object.entries((raw['links'] ?? {}) as Record<string, Record<string, unknown>>)) {
    links.set(type, { from: String(def['From']), to: String(def['To']) });
  }
  const schemaVersion = typeof raw['schema_version'] === 'number' ? raw['schema_version'] : undefined;
  return { name, schemaVersion, datatypes, components, links, raw };
}
