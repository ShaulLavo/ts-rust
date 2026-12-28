import type { LanguageService } from "./core.js";

export const Action = {
    initialize: "initialize",
    request: "request",
    invalidate: "invalidate",
    dispose: "dispose",
} as const;

export const Method = {
    request: Action.request,
    updateFiles: "updateFiles",
    deleteFiles: "deleteFiles",
    dispose: Action.dispose,
} as const satisfies { [K in keyof LanguageService]: K };

export const READY = 0;

export type Operation = {
    [K in keyof LanguageService]: { method: K; args: Parameters<LanguageService[K]> };
}[keyof LanguageService];

export type WorkerCall = Operation & { id: number };

export interface ServiceError {
    message: string;
    code?: number;
    data?: unknown;
    stderr?: string;
    fatal?: boolean;
}

export interface WorkerReply {
    id: number;
    result?: unknown;
    error?: ServiceError;
}
