import ts from "typescript";

// Scan trivia as tokens so text inside strings, line comments or another
// comment cannot accidentally grant permission to replay.
export function hasMarker(node: ts.Node, source: ts.SourceFile, marker: string): boolean {
  const trivia = source.text.slice(node.getFullStart(), node.getStart(source));
  if (!trivia.includes(marker)) {
    return false;
  }
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    trivia,
  );
  let matched = false;
  for (
    let token = scanner.scan();
    token !== ts.SyntaxKind.EndOfFileToken;
    token = scanner.scan()
  ) {
    if (
      token === ts.SyntaxKind.WhitespaceTrivia ||
      token === ts.SyntaxKind.NewLineTrivia
    ) {
      continue;
    }
    matched =
      token === ts.SyntaxKind.MultiLineCommentTrivia &&
      scanner.getTokenText().slice(2, -2).trim() === marker;
  }
  return matched;
}
