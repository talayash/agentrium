import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every module that renders @monaco-editor/react must import monacoSetup first.
// Without it, loader.init() runs before loader.config({ monaco }) and falls back
// to a jsdelivr <script> that the CSP blocks. The loader then rejects with a DOM
// Event (reported as "UnhandledRejection: [object Event]") and stays rejected,
// so every editor in the session hangs on "Loading...". 1.42.9 shipped this when
// FileEditorView went lazy and stopped loading monacoSetup at startup.
const SRC = resolve(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

const MONACO_REACT_IMPORT = /^import\s+(?!type\b)[^;]*from\s+['"]@monaco-editor\/react['"]/m;
const SETUP_IMPORT = /^import\s+(?:[^;]*from\s+)?['"]\.{1,2}\/(?:components\/)?monacoSetup['"]/m;

describe('monacoSetup import guard', () => {
  const consumers = sourceFiles(SRC).filter(
    (f) => !f.endsWith('monacoSetup.ts') && MONACO_REACT_IMPORT.test(readFileSync(f, 'utf8')),
  );

  it('finds the Monaco editor consumers', () => {
    expect(consumers.length).toBeGreaterThan(0);
  });

  it.each(consumers.map((f) => [f.slice(SRC.length + 1)]))('%s imports monacoSetup', (rel) => {
    const text = readFileSync(join(SRC, rel), 'utf8');
    expect(SETUP_IMPORT.test(text)).toBe(true);
  });
});
