import { parentPort, workerData } from "node:worker_threads";
import { createLanguageService, type LanguageService } from "./core.js";
import { Method, READY, type ServiceError, type WorkerCall, type WorkerReply } from "./service-protocol.js";

if (!parentPort) throw new Error("language-service worker requires a parent port");
const port = parentPort;
const send = (reply: WorkerReply) => port.postMessage(reply);

function sendError(id: number, cause: unknown) {
    const error: ServiceError = cause instanceof Error ? cause : new Error(String(cause));
    const { message, code, data, stderr, fatal } = error;
    send({ id, error: { message, code, data, stderr, fatal } });
}

function invoke(service: LanguageService, call: WorkerCall) {
    switch (call.method) {
        case Method.request: return service.request(...call.args);
        case Method.updateFiles: return service.updateFiles(...call.args);
        case Method.deleteFiles: return service.deleteFiles(...call.args);
        case Method.dispose: return service.dispose();
    }
}

try {
    const service = await createLanguageService(workerData.module, { ...workerData.options, jspi: false });
    port.on("message", async (call: WorkerCall) => {
        try {
            send({ id: call.id, result: await invoke(service, call) });
        } catch (error) {
            sendError(call.id, error);
        }
    });
    send({ id: READY });
} catch (error) {
    sendError(READY, error);
}
