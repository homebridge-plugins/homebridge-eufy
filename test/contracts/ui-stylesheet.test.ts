import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(`../../homebridge-ui/public/${file}`, import.meta.url), 'utf8');

describe('custom UI stylesheet', () => {
  /**
   * Every class the markup and the page scripts name literally has a rule in the stylesheet, so a class never stands
   * for a style nothing draws.
   */
  it('styles every class the page names', () => {
    const stylesheet = read('app.css');
    const named = [read('index.html'), read('js/dashboard.js'), read('js/app.js')]
      .flatMap((source) => [...source.matchAll(/(?<![\w-])class(?:Name)?\s*=\s*\\?["'`]([^"'`\\]*)/g)])
      .flatMap(([, list]) => list!.split(/\s+/))
      .filter((name) => /^[a-z][\w-]*$/.test(name));
    expect([...new Set(named)].filter((name) => !new RegExp(`\\.${name}(?![\\w-])`).test(stylesheet)).sort()).toEqual(
      [],
    );
  });
});
