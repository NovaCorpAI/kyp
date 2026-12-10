/**
 * Canonical JSON for KYP (spec 4.4): RFC 8785 (JCS) restricted to what a KYP
 * document may contain. Strings, booleans, safe integers, arrays and plain
 * objects are accepted; anything else throws, so a float or a `null` can never
 * be signed by accident.
 */
export function canonicalize(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError("KYP documents carry integers only; amounts are decimal strings");
    }
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (isPlainObject(value)) {
    // JCS sorts by UTF-16 code units, which is the default JavaScript sort.
    const members = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`value of type ${value === null ? "null" : typeof value} is not allowed`);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
