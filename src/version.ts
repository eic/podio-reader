/** A podio-style semantic version: podio build versions and datamodel versions. */
export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/**
 * Reads a version in either on-disk form: the `podio::version::Version` struct
 * of TTree files (`{major, minor, patch}`) or the `std::vector<uint16_t>` of
 * RNTuple files (`[major, minor, patch]`). Anything else gives undefined.
 */
export function toVersion(value: unknown): Version | undefined {
  if (value == null) return undefined;
  if (typeof value === 'object' && 'major' in value) {
    const v = value as { major: unknown; minor?: unknown; patch?: unknown };
    return { major: Number(v.major), minor: Number(v.minor ?? 0), patch: Number(v.patch ?? 0) };
  }
  if (typeof value === 'object' && typeof (value as ArrayLike<unknown>).length === 'number') {
    const a = Array.from(value as ArrayLike<unknown>, Number);
    if (a.length === 0) return undefined;
    return { major: a[0] ?? 0, minor: a[1] ?? 0, patch: a[2] ?? 0 };
  }
  return undefined;
}

/** Negative, zero or positive, like a sort comparator. */
export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** True when `v` is older than `major.minor.patch`. */
export function isOlderThan(v: Version, major: number, minor: number, patch: number): boolean {
  return compareVersions(v, { major, minor, patch }) < 0;
}

/** `1.10.0`, as podio prints a version. */
export function versionString(v: Version): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}
