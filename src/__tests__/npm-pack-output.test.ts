import { describe, expect, it } from 'vitest';
import { parseNpmPackOutput } from '../../tests/acceptance/lib/npm-pack-output.js';

const pkg = { name: '@mainwp/control', version: '2.0.0', filename: 'mainwp-control-2.0.0.tgz', shasum: 'sha1', integrity: 'sha512-main' };
const dependency = { name: '@napi-rs/keyring', version: '2.1.3', filename: 'napi-rs-keyring-2.1.3.tgz', shasum: 'sha1', integrity: 'sha512-dependency' };

describe('parseNpmPackOutput', () => {
  it('reads the npm 10 and 11 array after lifecycle output', () => {
    expect(parseNpmPackOutput(`> prepack\n${JSON.stringify([pkg, dependency], null, 2)}\n`))
      .toEqual([pkg, dependency]);
  });

  it('reads the npm 12 package map', () => {
    expect(parseNpmPackOutput(JSON.stringify({ [pkg.name]: pkg, [dependency.name]: dependency }, null, 2)))
      .toEqual([pkg, dependency]);
  });
});
