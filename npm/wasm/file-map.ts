import type { FileUpdateOptions, HostFileSystem, LanguageServiceOptions, memoryFileSystem } from "./core.js";

type Files = NonNullable<LanguageServiceOptions["files"]>;
type CanonicalPaths = NonNullable<FileUpdateOptions["canonicalPaths"]>;

function isMap(files: Files): files is ReadonlyMap<string, string> {
    return Symbol.iterator in files && typeof files[Symbol.iterator] === "function";
}

function isAbsolute(path: string) {
    return typeof path === "string" && path.startsWith("/");
}

export function filePaths(paths: readonly string[]) {
    return Array.from(paths, path => {
        if (!isAbsolute(path)) throw new TypeError("file paths must be absolute");
        return path;
    });
}

/** Snapshots a structural readonly map or a record of project files. */
export function fileEntries(files: Files = {}): [string, string][] {
    const entries = isMap(files)
        ? Array.from(files, ([path, text]): [string, string] => [path, text])
        : Object.entries(files);
    for (const [path, text] of entries) {
        if (!isAbsolute(path) || typeof text !== "string") {
            throw new TypeError("files must map absolute paths to text");
        }
    }
    return entries;
}

export type FileUpdates = ReturnType<typeof serviceFiles>["files"];

// Go: tspath/path.go:665 ToFileNameLowerCase. Fold one rune at a time and
// keep capital dotted I distinct, just as the compiler's document keys do.
function fold(path: string) {
    if (/^[\x20-\x7e]*$/.test(path)) return path.toLowerCase();
    return path.replace(/[^\u0130]/gu, rune => rune.toLowerCase());
}

function canonicalMap(paths: CanonicalPaths, key: (path: string) => string) {
    if (!paths || typeof paths !== "object" || Array.isArray(paths) || Symbol.iterator in paths) {
        throw new TypeError("canonicalPaths must be a record of absolute paths");
    }
    const links = new Map<string, string>();
    for (const [path, target] of Object.entries(paths)) {
        if (!isAbsolute(path) || !isAbsolute(target)) {
            throw new TypeError("canonicalPaths must map absolute paths to absolute paths");
        }
        const alias = key(path);
        const source = key(target);
        const previous = links.get(alias);
        if (previous !== undefined && previous !== source) throw new TypeError(`conflicting targets for ${path}`);
        links.set(alias, source);
    }
    for (const source of links.values()) {
        const target = links.get(source);
        if (target !== undefined && target !== source) throw new TypeError("a link must target a canonical file");
    }
    return links;
}

type DirectoryEntry = NonNullable<ReturnType<HostFileSystem["readDirectory"]>>[number];
const EntryKind = { file: "file", directory: "directory" } as const;

/** The map keys determine identity. A service can retain the supplied spelling for display. */
export function readDirectory(files: ReadonlyMap<string, string>, path: string, names?: ReadonlyMap<string, string>) {
    const prefix = path.endsWith("/") ? path : path + "/";
    const entries = new Map<string, DirectoryEntry>();
    for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const slash = key.indexOf("/", prefix.length);
        const end = slash < 0 ? key.length : slash;
        const id = key.slice(prefix.length, end);
        if (entries.has(id)) continue;
        const name = names?.get(key)?.slice(prefix.length, end) ?? id;
        entries.set(id, { name, kind: slash < 0 ? EntryKind.file : EntryKind.directory });
    }
    return entries.size || path === "/" ? Array.from(entries.values()) : undefined;
}

const BOM = "\uFEFF";
const scriptExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

export function serviceFiles(options: LanguageServiceOptions, memory: typeof memoryFileSystem) {
    const data = memory();
    const key = options.caseInsensitive ? fold : (path: string) => path;
    const names = options.caseInsensitive ? new Map<string, string>() : undefined;
    let links: ReadonlyMap<string, string> | undefined;

    function write(entries: ReturnType<typeof fileEntries>, next?: ReadonlyMap<string, string>) {
        for (const [path, text] of entries) {
            const id = key(path);
            if (names && !names.has(id)) names.set(id, path);
            // The Wasm file decoder consumes one UTF-8 signature. Supply it
            // separately so the script's own U+FEFF still occupies a column.
            // A shebang must stay at the start of the parser input. Code starts on the next line.
            const needsSignature = text.startsWith(BOM) && !text.startsWith("#!", 1) && scriptExtension.test(path);
            data.files.set(id, needsSignature ? BOM + text : text);
        }
        if (next) links = next;
    }
    write(fileEntries(options.files));

    const files = {
        prepare(changes: Files, { openFiles, canonicalPaths }: FileUpdateOptions = {}) {
            if (openFiles !== undefined && !Array.isArray(openFiles)) throw new TypeError("openFiles must be an array");
            const entries = fileEntries(changes);
            const next = canonicalPaths === undefined ? undefined : canonicalMap(canonicalPaths, key);
            return {
                openFiles: openFiles === undefined ? undefined : filePaths(openFiles),
                apply: () => write(entries, next),
            };
        },
        delete(path: string) {
            const id = key(path);
            names?.delete(id);
            data.files.delete(id);
        },
        clear() {
            data.files.clear();
            names?.clear();
            links = undefined;
        },
    };

    function realpath(path: string) {
        const id = key(path);
        const source = links?.get(id);
        if (source && data.files.has(id) && data.files.has(source)) return names?.get(source) ?? source;
        return names?.get(id) ?? data.realpath?.(id);
    }

    const fs: HostFileSystem = names ? {
        readFile: path => data.readFile(fold(path)),
        stat: path => data.stat(fold(path)),
        readDirectory: path => readDirectory(data.files, fold(path), names),
        realpath,
    } : { ...data, realpath };
    return { files, fs };
}
