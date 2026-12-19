import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

export interface OwnerText {
  file: string;
  line: number;
  text: string;
}

/** Words the owner no longer sees: the interface says Product, Customer, What is included, Failed-payment recovery, Team account and licence. */
export const REPLACED_WORDS = /\b(end[- ]?users?|entitlements?|dunning|organi[sz]ations?|applications?|licenses?)\b(?![:/])/i;

const NOT_TEXT_ATTRIBUTES = new Set([
  'className', 'href', 'id', 'name', 'key', 'type', 'htmlFor', 'pattern', 'autoComplete', 'role', 'method',
  'rel', 'target', 'src', 'action', 'value', 'defaultValue', 'inputMode', 'form', 'formAction', 'accept',
  'flag', 'param', 'cookie', 'storageKey', 'field', 'tab', 'segment', 'path', 'kind', 'code', 'language',
]);

const TEXT_PROPERTIES = /^(label|title|heading|description|hint|help|message|text|placeholder|ariaLabel|aria-label|empty|emptyText|emptyMessage|confirmLabel|confirmText|pendingLabel|submitLabel|cta|ctaLabel|body|summary|keywords|note|blurb|caption|subtitle|lead|detail|explain|explanation|tooltip|fix)$/;

const CODE_TAGS = new Set(['code', 'pre', 'kbd', 'samp']);

function insideCodeElement(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isJsxElement(p) && CODE_TAGS.has(p.openingElement.tagName.getText())) return true;
  }
  return false;
}

function looksLikeCode(text: string): boolean {
  return text.includes('\n') || /=>|\bimport\b|\bcurl\b|\bawait\b|\(\{|;\s*$|^\s*-H |\\\s*$/.test(text) || /^\/\S*$/.test(text);
}

function propertyName(node: ts.Node): string | undefined {
  const p = node.parent;
  if (p && ts.isPropertyAssignment(p) && p.initializer === node) return p.name.getText().replace(/['"]/g, '');
  return undefined;
}

function ownerText(node: ts.Node): string | undefined {
  if (ts.isJsxText(node)) {
    const text = node.getText().replace(/\s+/g, ' ').trim();
    return text && !insideCodeElement(node) ? text : undefined;
  }
  if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node) && !ts.isTemplateExpression(node)) return undefined;
  if (ts.isTemplateExpression(node)) {
    const text = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('…');
    return judge(node, text);
  }
  return judge(node, node.text);
}

function judge(node: ts.Node, text: string): string | undefined {
  const parent = node.parent;
  if (!parent || ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isLiteralTypeNode(parent)) return undefined;
  if (insideCodeElement(node) || looksLikeCode(text)) return undefined;
  const slot = renderedSlot(node);
  const attribute = slot.parent && ts.isJsxAttribute(slot.parent) ? slot.parent : slot.parent?.parent && ts.isJsxAttribute(slot.parent.parent) ? slot.parent.parent : undefined;
  if (attribute) {
    const name = attribute.name.getText();
    return NOT_TEXT_ATTRIBUTES.has(name) || name.startsWith('data-') ? undefined : text;
  }
  const prop = propertyName(node);
  if (prop === 'keywords') return undefined;
  if (prop && TEXT_PROPERTIES.test(prop)) return text;
  if (slot.parent && ts.isJsxExpression(slot.parent)) return /[a-z]{2}/i.test(text) ? text : undefined;
  return /\S\s+\S/.test(text) && /[a-z]{2}/i.test(text) ? text : undefined;
}

/** Climbs out of `a ? 'Turn on' : 'Turn off'` and parentheses, so a one-word branch is judged by where it renders. */
function renderedSlot(node: ts.Node): ts.Node {
  let current = node;
  while (current.parent && (ts.isParenthesizedExpression(current.parent) || (ts.isConditionalExpression(current.parent) && current !== current.parent.condition))) {
    current = current.parent;
  }
  return current;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** Every piece of text in the panel's source that reaches the owner's screen, as best a syntax walk can tell. */
export function ownerFacingText(panelRoot: string): OwnerText[] {
  const found: OwnerText[] = [];
  for (const path of sourceFiles(join(panelRoot, 'src'))) {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      const text = ownerText(node);
      if (text !== undefined) {
        found.push({ file: relative(panelRoot, path), line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}
