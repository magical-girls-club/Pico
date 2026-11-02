import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const sourceFile = (path: string) =>
  ts.createSourceFile(path, source(path), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function typescriptFiles(directory: string): string[] {
  return readdirSync(new URL(directory, import.meta.url), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return typescriptFiles(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });
}

function moduleReferences(file: ts.SourceFile): Array<{ specifier: string; runtime: boolean }> {
  const references: Array<{ specifier: string; runtime: boolean }> = [];
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      references.push({
        specifier: statement.moduleSpecifier.text,
        runtime: !statement.importClause?.isTypeOnly,
      });
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      references.push({ specifier: statement.moduleSpecifier.text, runtime: !statement.isTypeOnly });
    }
  }
  return references;
}

describe('tool and PluginHost module boundaries', () => {
  it('keeps every contract free of implementation-layer imports and exports', () => {
    const files = typescriptFiles('../src/contracts');
    const violations = files.flatMap((path) =>
      moduleReferences(sourceFile(path))
        .filter(({ specifier }) => /(?:^|\/)(?:executor|runtime|web)(?:\/|$)/.test(specifier))
        .map(({ specifier }) => `${relative(new URL('../src', import.meta.url).pathname, new URL(path, import.meta.url).pathname)} -> ${specifier}`),
    );

    expect(violations).toEqual([]);
  });

  it('keeps PluginHost free of Runtime value dependencies', () => {
    const references = moduleReferences(sourceFile('../src/plugins/host.ts'));
    expect(references.filter(({ runtime, specifier }) => runtime && /(?:^|\/)runtime(?:\/|$)/.test(specifier))).toEqual([]);
  });

  it('keeps the shared registry free of execution-side value dependencies', () => {
    const references = moduleReferences(sourceFile('../src/tools/catalog.ts'));
    expect(references.filter(({ runtime, specifier }) => runtime && /(?:^|\/)(?:executor|runtime)(?:\/|$)/.test(specifier))).toEqual([]);
  });
});
