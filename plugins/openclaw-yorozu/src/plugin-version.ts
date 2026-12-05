// SemVer precedence ignores build metadata. Digit strings can exceed Number.MAX_SAFE_INTEGER.
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;

export function isPluginVersion(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 128) return false;
  const match = semver.exec(value);
  return !!match && !match[4]?.split(".").some((part) => /^0\d+$/.test(part));
}

export function comparePluginVersions(a: string, b: string): number {
  const left = semver.exec(a)!;
  const right = semver.exec(b)!;
  const numeric = (x: string, y: string) => Number(BigInt(x) - BigInt(y));
  for (let i = 1; i <= 3; i++) {
    const difference = numeric(left[i]!, right[i]!);
    if (difference) return difference;
  }
  if (!left[4] || !right[4]) return Number(!left[4]) - Number(!right[4]);
  const leftIds = left[4].split(".");
  const rightIds = right[4].split(".");
  for (let i = 0; i < Math.min(leftIds.length, rightIds.length); i++) {
    const x = leftIds[i]!;
    const y = rightIds[i]!;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return numeric(x, y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return leftIds.length - rightIds.length;
}
