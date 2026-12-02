import { createHash } from "node:crypto";

export const SIGNATURE_PROFILE_ID = "ROZUM-SIG-ED25519-JCS-2.2.0";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertUnicodeScalarString(value, path) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError(`${path}: lone high surrogate is forbidden by RFC 8785`);
      }
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new TypeError(`${path}: lone low surrogate is forbidden by RFC 8785`);
    }
  }
}

export function canonicalizeJcs(value, path = "$") {
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path}: non-finite number is not JSON`);
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    assertUnicodeScalarString(value, path);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonicalizeJcs(item, `${path}[${index}]`)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const members = [];
    for (const key of Object.keys(value).sort()) {
      assertUnicodeScalarString(key, `${path} property name`);
      members.push(`${JSON.stringify(key)}:${canonicalizeJcs(value[key], `${path}.${key}`)}`);
    }
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`${path}: unsupported value type ${typeof value}`);
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}
