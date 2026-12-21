export function summarizeValue(value) {
  if (typeof value === "function") return { type: "function" };
  if (Array.isArray(value)) return { type: "array", length: value.length };
  if (value && typeof value === "object") {
    return { type: "object", keys: Object.keys(value).sort() };
  }
  return { type: typeof value, value };
}
