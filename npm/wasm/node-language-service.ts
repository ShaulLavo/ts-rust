import { Worker } from "node:worker_threads";
import type { LanguageService, LanguageServiceOptions, WasmModule } from "./core.js";
import { fileEntries } from "./file-map.js";
import { Method, READY, type Operation, type WorkerCall, type WorkerReply } from "./service-protocol.js";

type Pending = Map<number, { resolve(value: unknown): void; reject(error: Error): void }>;

/** Each persistent Node service owns a worker and its large native stack. */
export async function createWorkerLanguageService(
    module: WasmModule,
    options: LanguageServiceOptions,
    stackSizeMb: number,
): Promise<LanguageService> {
    const worker = new Worker(new URL("./language-service-worker.js", import.meta.url), {
        workerData: {
            module,
            options: {
                files: new Map(fileEntries(options.files)),
                cwd: options.cwd,
                args: options.args,
                capabilities: options.capabilities,
                caseInsensitive: options.caseInsensitive,
            },
        },
        execArgv: [],
        resourceLimits: { stackSizeMb },
    });
    const pending: Pending = new Map();
    let nextId = READY + 1;
    let failure: Error | undefined;
    let disposal: Promise<void> | undefined;
    let termination: Promise<number> | undefined;
    const ready = new Promise((resolve, reject) => pending.set(READY, { resolve, reject }));
    const terminate = () => termination ??= worker.terminate();
    const fail = (error: Error) => {
        failure ??= error;
        for (const request of pending.values()) request.reject(failure);
        pending.clear();
        void terminate();
    };
    worker.on("message", (message: WorkerReply) => {
        const request = pending.get(message.id);
        if (!request) return;
        const error = message.error && Object.assign(new Error(message.error.message), message.error);
        if (error?.fatal) return fail(error);
        pending.delete(message.id);
        if (error) return request.reject(error);
        request.resolve(message.result);
    });
    worker.on("error", fail);
    worker.on("exit", code => {
        if (!termination) fail(new Error(`language-service worker exited with code ${code}`));
    });

    function invoke(operation: Operation) {
        if (failure) return Promise.reject(failure);
        return postRequest(worker, pending, { id: nextId++, ...operation });
    }
    function request(operation: Operation) {
        if (disposal) return Promise.reject(new Error("language service is disposed"));
        return invoke(operation);
    }
    async function close() {
        try {
            if (!failure) await invoke({ method: Method.dispose, args: [] });
        } finally {
            await terminate();
        }
    }

    try {
        await ready;
    } catch (error) {
        await terminate();
        throw error;
    }
    return {
        request: (method, params = {}) => request({ method: Method.request, args: [method, params] }),
        async updateFiles(files, metadata) {
            await request({ method: Method.updateFiles, args: [new Map(fileEntries(files)), metadata] });
        },
        async deleteFiles(paths) {
            await request({ method: Method.deleteFiles, args: [Array.from(paths)] });
        },
        dispose() {
            disposal ??= close();
            return disposal;
        },
    };
}

function postRequest(worker: Worker, pending: Pending, message: WorkerCall) {
    return new Promise((resolve, reject) => {
        pending.set(message.id, { resolve, reject });
        try {
            worker.postMessage(message);
        } catch (error) {
            pending.delete(message.id);
            reject(error);
        }
    });
}
