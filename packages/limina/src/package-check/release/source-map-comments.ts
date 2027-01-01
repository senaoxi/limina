import ts from 'typescript';

interface ParsedJavaScript extends ts.SourceFile {
  readonly parseDiagnostics: readonly ts.Diagnostic[];
}

function parseJavaScript(source: string, fileName: string): ts.SourceFile {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  ) as ParsedJavaScript;
  if (!Array.isArray(file.parseDiagnostics)) {
    throw new TypeError(
      `Unable to inspect source map comments in ${fileName}: parser diagnostics are unavailable.`,
    );
  }
  if (file.parseDiagnostics.length > 0) {
    const reason = ts.flattenDiagnosticMessageText(
      file.parseDiagnostics[0]!.messageText,
      '\n',
    );
    throw new Error(
      `Unable to inspect source map comments in ${fileName}: JavaScript parsing failed: ${reason}`,
    );
  }
  return file;
}

function isDirective(
  source: string,
  kind:
    | ts.SyntaxKind.MultiLineCommentTrivia
    | ts.SyntaxKind.SingleLineCommentTrivia,
  pos: number,
  end: number,
): boolean {
  const bodyEnd = kind === ts.SyntaxKind.MultiLineCommentTrivia ? end - 2 : end;
  return /^\s*#\s*sourceMappingURL\s*=/u.test(source.slice(pos + 2, bodyEnd));
}

function collectScannerDisambiguationStarts(file: ts.SourceFile): {
  regexStarts: Set<number>;
  templateTailStarts: Set<number>;
} {
  const regexStarts = new Set<number>();
  const templateTailStarts = new Set<number>();
  const pending: ts.Node[] = [file];
  const enqueue = (node: ts.Node): void => {
    pending.push(node);
  };
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (ts.isRegularExpressionLiteral(node)) {
      regexStarts.add(node.getStart(file));
    } else if (ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      templateTailStarts.add(node.getStart(file));
    }
    ts.forEachChild(node, enqueue);
  }
  return { regexStarts, templateTailStarts };
}

export function hasSourceMappingUrlDirective(
  source: string,
  fileName: string,
): boolean {
  const file = parseJavaScript(source, fileName);
  if (!source.includes('sourceMappingURL')) return false;

  const { regexStarts, templateTailStarts } =
    collectScannerDisambiguationStarts(file);
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    source,
  );
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      (token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia) &&
      isDirective(source, token, scanner.getTokenPos(), scanner.getTextPos())
    ) {
      return true;
    }
    if (
      (token === ts.SyntaxKind.SlashToken ||
        token === ts.SyntaxKind.SlashEqualsToken) &&
      regexStarts.has(scanner.getTokenPos())
    ) {
      scanner.reScanSlashToken();
    } else if (
      token === ts.SyntaxKind.CloseBraceToken &&
      templateTailStarts.has(scanner.getTokenPos())
    ) {
      scanner.reScanTemplateToken(false);
    }
    token = scanner.scan();
  }
  return false;
}
