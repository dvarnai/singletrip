import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

function sourcePath(path: string): string {
  return path.startsWith("file:") ? fileURLToPath(path) : resolve(path);
}

function projectPath(path: string): boolean {
  return !/(?:^|[/\\])node_modules(?:[/\\]|$)/iu.test(path);
}

// Config parsing normally expands include globs. Only resolution options are
// needed here, and dependency packages must never become trusted project code.
const host = {
  useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
  getCurrentDirectory: () => ts.sys.getCurrentDirectory(),
  fileExists: (path: string) => projectPath(path) && ts.sys.fileExists(path),
  directoryExists: (path: string) => projectPath(path) && ts.sys.directoryExists(path),
  readFile: (path: string) => (projectPath(path) ? ts.sys.readFile(path) : undefined),
  readDirectory: () => [],
  onUnRecoverableConfigFileDiagnostic: () => undefined,
};

function optionsFor(entry: string): ts.CompilerOptions {
  const config = ts.findConfigFile(dirname(entry), host.fileExists);
  const parsed = config && ts.getParsedCommandLineOfConfigFile(config, {}, host);
  return {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    ...(parsed && parsed.options),
  };
}

function canonical(file: string): string {
  const path = resolve(file);
  return host.useCaseSensitiveFileNames ? path : path.toLowerCase();
}

// In the development checkout the package's own tsconfig points its public
// entrypoints at source. A consumer's identically named alias is ordinary
// project code and must be inspected, just like any other local import.
const ownConfig = canonical(
  fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
);
const ownRuntime = canonical(
  fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
);

function selfImport(options: ts.CompilerOptions, specifier: string, file: string) {
  const config = options.configFilePath;
  const mapped = options.paths?.[specifier]?.[0];
  return (
    typeof config === "string" &&
    canonical(config) === ownConfig &&
    mapped &&
    canonical(resolve(dirname(config), mapped)) === canonical(file)
  );
}

function redirects(options: ts.CompilerOptions, specifier: string) {
  return Object.keys(options.paths ?? {}).some((pattern) => {
    const wildcard = pattern.indexOf("*");
    if (wildcard < 0) {
      return pattern === specifier;
    }
    // A catch-all path can be a package fallback. A specific project alias
    // that failed to resolve should be reported as missing.
    return (
      pattern !== "*" &&
      specifier.startsWith(pattern.slice(0, wildcard)) &&
      specifier.endsWith(pattern.slice(wildcard + 1))
    );
  });
}

// Per-transform caches share source identity across diamonds and cycles,
// without retaining trusted declarations when a file or tsconfig changes.
const projects = new WeakMap<ts.SourceFile, Project>();

class Project {
  private readonly files = new Map<string, ts.SourceFile | null>();
  private readonly options: ts.CompilerOptions;
  private readonly cache: ts.ModuleResolutionCache;

  public constructor(entry: ts.SourceFile) {
    const file = sourcePath(entry.fileName);
    this.files.set(canonical(file), entry);
    this.options = optionsFor(file);
    this.cache = ts.createModuleResolutionCache(dirname(file), canonical, this.options);
  }

  public lookup(source: ts.SourceFile, specifier: string) {
    const path = specifier.startsWith("file:") ? fileURLToPath(specifier) : specifier;
    if (isAbsolute(path) && canonical(path) === ownRuntime) {
      return "singletrip";
    }
    const resolved = ts.resolveModuleName(
      path,
      sourcePath(source.fileName),
      this.options,
      host,
      this.cache,
    ).resolvedModule;
    if (!resolved) {
      // An explicit redirect that could not be inspected (for instance into
      // node_modules) cannot confer the original package's contracts.
      return isAbsolute(path) ||
        /^\.{1,2}\//u.test(path) ||
        redirects(this.options, specifier)
        ? null
        : specifier;
    }
    const file = resolved.resolvedFileName;
    if (canonical(file) === ownRuntime) {
      return "singletrip";
    }
    if (selfImport(this.options, specifier, file)) {
      return specifier;
    }
    if (
      resolved.isExternalLibraryImport ||
      !/\.[cm]?tsx?$/iu.test(file) ||
      /\.d\.[cm]?ts$/iu.test(file) ||
      !projectPath(ts.sys.realpath?.(file) ?? file)
    ) {
      return null;
    }
    const key = canonical(file);
    const known = this.files.get(key);
    if (known !== undefined) {
      return known;
    }
    const text = host.readFile(file);
    const target =
      text === undefined
        ? null
        : ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    this.files.set(key, target);
    if (target) {
      projects.set(target, this);
    }
    return target;
  }
}

export function projectSource(source: ts.SourceFile, specifier: string) {
  const project = projects.get(source) ?? new Project(source);
  projects.set(source, project);
  return project.lookup(source, specifier);
}
