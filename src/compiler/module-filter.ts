// Global and sticky filters remember the previous match. A fresh matcher
// starts at zero for every module and leaves the caller's lastIndex intact.
export function matchesModule(pattern: RegExp, fileName: string): boolean {
  const matcher = pattern.global || pattern.sticky ? new RegExp(pattern) : pattern;
  return matcher.test(fileName);
}
