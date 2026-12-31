import type { LanguageService, LanguageServiceOptions } from "./core.js";
import { filePaths, type FileUpdates } from "./file-map.js";
import { Action, type ServiceError } from "./service-protocol.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface ServiceExports {
    memory: WebAssembly.Memory;
    ts_input(length: number): number;
    ts_service(): void;
    ts_output(): number;
    ts_output_len(): number;
}

interface Host {
    detach(): void;
    stderrText(): string;
}

type Invoke = () => void | Promise<void>;

export async function startService(
    exports: ServiceExports | undefined,
    host: Host,
    files: FileUpdates,
    options: LanguageServiceOptions,
    asyncWasmCall: (fn: Invoke, jspi?: boolean) => Invoke,
): Promise<LanguageService> {
    if (typeof exports?.ts_service !== "function") {
        throw new Error("ts-rust: build the language service with WASM_LSP=1 scripts/wasm/build.sh");
    }
    let invoke: Invoke | undefined = asyncWasmCall(exports.ts_service, options.jspi);
    let queue = Promise.resolve();
    let disposal: Promise<void> | undefined;
    let failure: Error | undefined;

    function release() {
        exports = undefined;
        invoke = undefined;
        host.detach();
        files.clear();
    }

    function call(request: object) {
        return send(JSON.stringify(request));
    }

    async function send(request: string) {
        if (failure) throw failure;
        if (!exports || !invoke) throw new Error("language service is disposed");
        const input = encoder.encode(request);
        let result: { result?: unknown; error?: ServiceError };
        try {
            const ptr = exports.ts_input(input.length) >>> 0;
            new Uint8Array(exports.memory.buffer).set(input, ptr);
            await invoke();
            result = JSON.parse(decoder.decode(new Uint8Array(
                exports.memory.buffer, exports.ts_output() >>> 0, exports.ts_output_len() >>> 0,
            )));
        } catch (error) {
            const cause = error instanceof Error ? error : new Error(String(error));
            failure = Object.assign(cause, { stderr: host.stderrText(), fatal: true });
            release();
            throw failure;
        }
        // A request error leaves the instance usable, including after a config edit.
        if (result.error) throw Object.assign(new Error(result.error.message), result.error);
        return result.result;
    }

    function enqueue<T>(operation: () => Promise<T>) {
        if (disposal) return Promise.reject(new Error("language service is disposed"));
        const result = queue.then(operation);
        queue = result.then(() => {}, () => {});
        return result;
    }

    async function close() {
        if (failure) return;
        try {
            await call({ action: Action.dispose });
        } finally {
            release();
        }
    }

    await call({
        action: Action.initialize,
        cwd: options.cwd ?? "/",
        args: options.args ?? [],
        caseInsensitive: options.caseInsensitive ?? false,
        capabilities: options.capabilities ?? {},
    });
    return {
        async request(method, params = {}) {
            const request = JSON.stringify({ action: Action.request, method, params });
            return enqueue(() => send(request));
        },
        async updateFiles(changes, metadata) {
            const update = files.prepare(changes, metadata);
            return enqueue(async () => {
                await call({ action: Action.invalidate, openFiles: update.openFiles });
                update.apply();
            });
        },
        async deleteFiles(paths) {
            const owned = filePaths(paths);
            return enqueue(async () => {
                await call({ action: Action.invalidate });
                for (const path of owned) files.delete(path);
            });
        },
        dispose() {
            disposal ??= queue.then(close);
            return disposal;
        },
    };
}
