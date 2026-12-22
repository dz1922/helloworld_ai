import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, '..', file), 'utf8');

// The colors of a CSS block or an Elyx token group, by name. `elyx normalize` writes white and black by name.
function colors(source: string, pattern: RegExp): Record<string, string> {
  const named: Record<string, string> = { '.white': '#ffffff', '.black': '#000000' };
  return Object.fromEntries([...source.matchAll(pattern)].map(([, name, value]) => [name, named[value] ?? value.toLowerCase()]));
}
const css = (block: string) => colors(block, /--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6});/g);
const elyx = (file: string) => colors(read(file), /^\s*([a-z0-9-]+):\s*(#[0-9a-fA-F]{6}|\.white|\.black),?$/gm);

test('the design tokens and the CSS both pages share hold the same palette, light and dark', () => {
  const base = read('src/base.css');
  const light = base.slice(base.indexOf(':root {'), base.indexOf('@media (prefers-color-scheme: dark)'));
  const dark = base.slice(base.indexOf('@media (prefers-color-scheme: dark)'));
  assert.ok(Object.keys(css(light)).length >= 30);
  assert.deepEqual(elyx('design/tokens/colors.elyx'), css(light));
  assert.deepEqual(elyx('design/tokens/colors-dark.elyx'), css(dark));
});
