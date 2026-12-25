import fs from "fs";
import path from "path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import en from "../../messages/en.json";
import { BASE_MESSAGES, SCOPED_MESSAGES, pickMessages } from "@/i18n/client-messages";

/**
 * Each route ships only the message namespaces listed in
 * src/i18n/client-messages.ts; a missing one renders raw keys in the browser.
 * This walks the import graph (static, re-export and dynamic imports) behind
 * every element of every page/layout/boundary, collects each message path its
 * useTranslations() calls can reach, and checks the providers around it.
 */

const ROOT = path.resolve(__dirname, "../..");
const APP = path.join(ROOT, "src/app");

type FileInfo = {
  source: ts.SourceFile;
  /** Local name → file it is imported from. */
  bindings: Map<string, string>;
  imports: string[];
  /** Message paths used: whole namespaces, or exact keys where provable. */
  namespaces: string[];
};

function resolveImport(from: string, spec: string): string | null {
  const base = spec.startsWith("@/")
    ? path.join(ROOT, "src", spec.slice(2))
    : spec.startsWith(".")
      ? path.resolve(path.dirname(from), spec)
      : null;
  if (!base) return null;
  for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const file = base + suffix;
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      return /\.tsx?$/.test(file) ? file : null;
    }
  }
  throw new Error(`Cannot resolve ${spec} from ${path.relative(ROOT, from)}`);
}

/**
 * The message paths behind one useTranslations("Ns") call: exact keys when the
 * translator is a local const only ever called with literal keys, otherwise
 * (computed key, translator passed on) the whole namespace.
 */
function messagePaths(call: ts.CallExpression, ns: string): string[] {
  const decl = call.parent;
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return [ns];
  const local = decl.name;
  let scope: ts.Node = decl;
  while (!ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;

  const keys = new Set<string>();
  let whole = false;
  const addKey = (arg: ts.Expression | undefined): void => {
    if (arg && ts.isStringLiteralLike(arg)) keys.add(`${ns}.${arg.text}`);
    else if (arg && ts.isConditionalExpression(arg)) {
      addKey(arg.whenTrue);
      addKey(arg.whenFalse);
    } else whole = true;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === local.text && node !== local) {
      const parent = node.parent;
      const isMemberName =
        (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
        parent.name === node;
      const isHookDep =
        ts.isArrayLiteralExpression(parent) &&
        ts.isCallExpression(parent.parent) &&
        /^use[A-Z]/.test(parent.parent.expression.getText()) &&
        parent.parent.arguments.at(-1) === parent;
      if (ts.isCallExpression(parent) && parent.expression === node) {
        addKey(parent.arguments[0]); // t("key")
      } else if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent
      ) {
        addKey(parent.parent.arguments[0]); // t.rich("key")
      } else if (!isMemberName && !isHookDep) {
        whole = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return whole ? [ns] : [...keys];
}

const files = new Map<string, FileInfo>();

function scan(file: string): FileInfo {
  const known = files.get(file);
  if (known) return known;
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const info: FileInfo = { source, bindings: new Map(), imports: [], namespaces: [] };
  files.set(file, info);
  const where = path.relative(ROOT, file);

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const spec = (node.moduleSpecifier as ts.StringLiteral).text;
      const target = resolveImport(file, spec);
      const clause = node.importClause;
      const named = clause?.namedBindings;
      if (target) {
        info.imports.push(target);
        if (clause?.name) info.bindings.set(clause.name.text, target);
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) info.bindings.set(el.name.text, target);
        }
      }
      if (/^(next|use)-intl/.test(spec) && named) {
        // An alias or namespace import would hide usages from this walk.
        if (ts.isNamespaceImport(named)) throw new Error(`${where}: import * from ${spec}`);
        for (const el of named.elements) {
          if (el.propertyName?.text === "useTranslations") {
            throw new Error(`${where}: aliased useTranslations`);
          }
          if (el.name.text === "useMessages" && where !== "src/i18n/MergeMessages.tsx") {
            throw new Error(`${where}: useMessages() sees only the delivered namespaces`);
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      const target = resolveImport(file, (node.moduleSpecifier as ts.StringLiteral).text);
      if (target) info.imports.push(target);
    } else if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (arg && ts.isStringLiteralLike(arg)) {
          const target = resolveImport(file, arg.text);
          if (target) info.imports.push(target);
        }
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "useTranslations") {
        if (!arg || !ts.isStringLiteralLike(arg)) {
          throw new Error(`${where}: useTranslations() needs a literal namespace`);
        }
        info.namespaces.push(...messagePaths(node, arg.text));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return info;
}

/** Every message path reachable from a module, with one file that uses it. */
function reachable(entry: string): Map<string, string> {
  const seen = new Set([entry]);
  const queue = [entry];
  const found = new Map<string, string>();
  for (let file = queue.pop(); file; file = queue.pop()) {
    const info = scan(file);
    for (const ns of info.namespaces) found.set(ns, path.relative(ROOT, file));
    for (const next of info.imports) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return found;
}

const covers = (delivered: readonly string[], ns: string) =>
  delivered.some((d) => ns === d || ns.startsWith(`${d}.`));

function scopeAttribute(tag: ts.JsxOpeningLikeElement): string {
  for (const attr of tag.attributes.properties) {
    if (
      ts.isJsxAttribute(attr) &&
      attr.name.getText() === "scope" &&
      attr.initializer &&
      ts.isStringLiteral(attr.initializer)
    ) {
      return attr.initializer.text;
    }
  }
  throw new Error("<ScopedMessages> needs a literal scope");
}

type Check = { scopes: Set<string>; missing: string[]; used: Set<string> };

function checkEntry(file: string): Check {
  const info = scan(file);
  const where = path.relative(ROOT, file);
  const out: Check = { scopes: new Set(), missing: [], used: new Set() };
  // The entry's own hooks run outside any provider it renders.
  for (const ns of info.namespaces) {
    if (!covers(BASE_MESSAGES, ns)) out.missing.push(`${where} itself uses "${ns}"`);
  }
  const rendered = new Set<string>();

  const visit = (node: ts.Node, scope: string | null): void => {
    let inner = scope;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = node.tagName.getText();
      const target = info.bindings.get(name.split(".")[0]);
      if (target && name !== "ScopedMessages") {
        rendered.add(target);
        const delivered = [
          ...BASE_MESSAGES,
          ...(scope ? SCOPED_MESSAGES[scope as keyof typeof SCOPED_MESSAGES] : []),
        ];
        for (const [ns, user] of reachable(target)) {
          out.used.add(ns);
          if (!covers(delivered, ns)) {
            out.missing.push(`<${name}> in ${where} reaches "${ns}" (${user})`);
          }
        }
      }
    }
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText() === "ScopedMessages") {
      inner = scopeAttribute(node.openingElement);
      if (!(inner in SCOPED_MESSAGES)) throw new Error(`${where}: unknown scope ${inner}`);
      out.scopes.add(inner);
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(info.source, null);

  // Imported but never seen as an element (dynamic(), a helper that returns
  // JSX, …): this walk can't place it, so it may only rely on the base set.
  for (const target of info.imports) {
    if (rendered.has(target) || target.startsWith(path.join(ROOT, "src/i18n/"))) continue;
    for (const [ns, user] of reachable(target)) {
      if (!covers(BASE_MESSAGES, ns)) {
        out.missing.push(`${path.relative(ROOT, target)} via ${where} reaches "${ns}" (${user})`);
      }
    }
  }
  return out;
}

const entries = (fs.readdirSync(APP, { recursive: true }) as string[])
  .filter((f) =>
    /(^|\/)(page|layout|template|default|loading|error|global-error|not-found)\.tsx$/.test(f)
  )
  .map((f) => path.join(APP, f))
  .sort();

const routeOf = (file: string) =>
  `/${path.relative(APP, path.dirname(file)).split(path.sep).join("/")}`;

function catalogHas(dotted: string): boolean {
  let node: unknown = en;
  for (const key of dotted.split(".")) {
    if (!node || typeof node !== "object" || !(key in node)) return false;
    node = (node as Record<string, unknown>)[key];
  }
  return true;
}

describe("client message delivery", () => {
  it("finds the app's pages", () => {
    expect(entries.length).toBeGreaterThan(15);
    expect(reachable(path.join(APP, "page.tsx")).size).toBeGreaterThan(50);
  });

  it.each(entries.map((f) => [path.relative(APP, f), f]))(
    "%s delivers every namespace its client components use",
    (_name, file) => {
      const { missing, scopes } = checkEntry(file);
      expect(missing).toEqual([]);
      const expected = file === path.join(APP, "layout.tsx") ? "chrome" : routeOf(file);
      expect([...scopes].filter((s) => s !== expected)).toEqual([]);
    }
  );

  it("lists no scope or namespace that nothing uses", () => {
    const stale: string[] = [];
    const used = new Map<string, Set<string>>();
    for (const file of entries) {
      const { scopes, used: names } = checkEntry(file);
      for (const scope of scopes) used.set(scope, names);
    }
    for (const [scope, paths] of Object.entries(SCOPED_MESSAGES)) {
      for (const p of paths) {
        const names = [...(used.get(scope) ?? [])];
        if (!names.some((ns) => covers([p], ns))) stale.push(`${scope}: ${p}`);
      }
    }
    expect(stale).toEqual([]);
  });

  it("only names groups that exist, and never splits a base namespace", () => {
    for (const p of [...BASE_MESSAGES, ...Object.values(SCOPED_MESSAGES).flat()]) {
      expect(catalogHas(p), p).toBe(true);
    }
    // Scopes merge over the base set per top-level namespace.
    for (const p of Object.values(SCOPED_MESSAGES).flat()) {
      expect(covers(BASE_MESSAGES, p), p).toBe(false);
    }
  });

  it("picks whole namespaces and nested groups", () => {
    const picked = pickMessages(en, ["Brand", "Positions.builtin"]);
    expect(picked).toEqual({ Brand: en.Brand, Positions: { builtin: en.Positions.builtin } });
    expect(pickMessages(en, ["Nope", "Nope.deeper"])).toEqual({ Nope: {} });
  });
});
