import type { HostFileSystem, LanguageServiceOptions, memoryFileSystem } from "./core.js";

type Files = NonNullable<LanguageServiceOptions["files"]>;

function isMap(files: Files): files is ReadonlyMap<string, string> {
    return typeof (files as ReadonlyMap<string, string>)?.[Symbol.iterator] === "function";
}

/** Snapshots a structural readonly map or a record of project files. */
export function fileEntries(files: Files = {}): [string, string][] {
    const entries = isMap(files)
        ? Array.from(files, ([path, text]): [string, string] => [path, text])
        : Object.entries(files);
    for (const [path, text] of entries) {
        if (typeof path !== "string" || !path.startsWith("/") || typeof text !== "string") {
            throw new TypeError("files must map absolute paths to text");
        }
    }
    return entries;
}

export type FileUpdates = {
    set(path: string, text: string): void;
    delete(path: string): void;
    clear(): void;
};

// Go: tspath/path.go:665 ToFileNameLowerCase. Fold one rune at a time and
// keep capital dotted I distinct, just as the compiler's document keys do.
function fold(path: string) {
    if (/^[\x20-\x7e]*$/.test(path)) return path.toLowerCase();
    return path.replace(/[^\u0130]/gu, rune => rune.toLowerCase());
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

export function serviceFiles(options: LanguageServiceOptions, memory: typeof memoryFileSystem) {
    const entries = fileEntries(options.files);
    if (!options.caseInsensitive) {
        const files = new Map(entries);
        return { files, fs: memory(files) };
    }

    const data = memory();
    const names = new Map<string, string>();
    const files: FileUpdates = {
        set(path, text) {
            const key = fold(path);
            if (!names.has(key)) names.set(key, path);
            data.files.set(key, text);
        },
        delete(path) {
            const key = fold(path);
            names.delete(key);
            data.files.delete(key);
        },
        clear() {
            data.files.clear();
            names.clear();
        },
    };
    for (const [path, text] of entries) files.set(path, text);

    const fs: HostFileSystem = {
        readFile: path => data.readFile(fold(path)),
        stat: path => data.stat(fold(path)),
        realpath(path) {
            const key = fold(path);
            return names.get(key) ?? data.realpath?.(key);
        },
        readDirectory: path => readDirectory(data.files, fold(path), names),
    };
    return { files, fs };
}
