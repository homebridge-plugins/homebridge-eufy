#!/usr/bin/env node
// Puts release $V's notes ($BODY) on top of CHANGELOG.md under `## <version> (<date>)`, their headings
// one level down and any `[!CAUTION]` or `[!WARNING]` block left out. A stable X.Y.Z replaces every
// X.Y prerelease's entry, whose notes stay on the releases page. A version already listed is left alone.
// The Release workflow runs it before `npm publish`, so the package carries its own entry, and again on
// the release's branch.
import { readFileSync, writeFileSync } from 'node:fs';

const { V, BODY = '' } = process.env;
if (!V) throw new Error('V names the version');
let s = readFileSync('CHANGELOG.md', 'utf8');
if (s.includes(`## ${V} (`)) {
  console.log(`CHANGELOG.md already lists ${V}`);
  process.exit(0);
}
const lines = [];
let skip = false;
for (const l of BODY.split(/\r?\n/)) {
  skip = l.startsWith('>') && (skip || /^[> ]*\[!(CAUTION|WARNING)\]/.test(l));
  if (!skip) lines.push(l.startsWith('#') ? `#${l}` : l);
}
if (!V.includes('-')) {
  const minor = V.split('.').slice(0, 2).join('\\.');
  s = s.replace(new RegExp(`^## ${minor}\\.\\d+-[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'gm'), '');
}
const entry = `## ${V} (${new Date().toISOString().slice(0, 10)})\n\n${lines.join('\n').trim()}\n\n`;
const i = s.indexOf('\n## ');
const out = i < 0 ? `${s.trimEnd()}\n\n${entry}` : s.slice(0, i + 1) + entry + s.slice(i + 1);
writeFileSync('CHANGELOG.md', `${out.trimEnd()}\n`);
