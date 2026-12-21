export interface NpmPackResult {
  name: string;
  version: string;
  filename: string;
  shasum: string;
  integrity: string;
}

export function parseNpmPackOutput(stdout: string): NpmPackResult[] {
  const trimmed = stdout.trim();
  const jsonStart = trimmed.search(/^(?:\[|\{)/m);
  const records = JSON.parse(trimmed.slice(Math.max(jsonStart, 0))) as
    NpmPackResult[] | Record<string, NpmPackResult>;
  return Array.isArray(records) ? records : Object.values(records);
}
