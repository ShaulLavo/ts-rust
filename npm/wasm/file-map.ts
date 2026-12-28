import type { LanguageServiceOptions } from "./core.js";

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
