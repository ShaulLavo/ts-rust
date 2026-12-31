import assert from "node:assert/strict";
import { test } from "node:test";
import { createLanguageService } from "../node.js";

const palette = "/palette/index.ts";
const preview = "/preview/use.ts";
const app = "/app/use.ts";
const link = "/node_modules/@studio/palette/index.ts";
const source = "export const base = 1";
const caller = "import * as theme from '../palette/index'; export const chosen: number = theme.base";
const appConfig = "/app/tsconfig.json";
const files = {
    "/palette/tsconfig.json": "{}",
    "/preview/tsconfig.json": "{}",
    "/dormant/tsconfig.json": "{}",
    [appConfig]: "{}",
    [palette]: source,
    [preview]: caller,
    "/dormant/use.ts": caller,
    [app]: "import * as theme from '@studio/palette'; export const chosen: number = theme.base",
    [link]: source,
};

const document = path => ({ uri: `file://${path}` });
const position = character => ({ line: 0, character });
const range = text => ({ start: position(text.indexOf("base")), end: position(text.indexOf("base") + 4) });

test("declaration rename follows an active relative caller across updates but leaves a preserved link alone", async t => {
    const service = await createLanguageService({ cwd: "/repo", files });
    t.after(() => service.dispose());
    const diagnose = path => service.request("textDocument/diagnostic", { textDocument: document(path) });
    assert.deepEqual((await diagnose(preview)).items, []);
    await service.updateFiles({
        [appConfig]: '{"compilerOptions":{"preserveSymlinks":true}}',
    }, { canonicalPaths: { [link]: palette } });
    assert.deepEqual((await diagnose(app)).items, []);

    const target = { textDocument: document(palette), position: range(source).start };
    const newName = "quantity";
    const rename = () => service.request("textDocument/rename", { ...target, newName });
    const declaration = [{ range: range(source), newText: newName }];
    const expected = {
        [document(palette).uri]: declaration,
        [document(preview).uri]: [{ range: range(caller), newText: newName }],
    };
    assert.deepEqual((await rename()).changes, expected);
    assert.deepEqual((await rename()).changes, expected);
    const references = await service.request("textDocument/references", {
        ...target, context: { includeDeclaration: false },
    });
    assert.deepEqual(references, [{ uri: document(preview).uri, range: range(caller) }]);

    const config = "/preview/tsconfig.json";
    await service.updateFiles({ [config]: "{" });
    await assert.rejects(diagnose(preview), error => !!error.data?.diagnostics?.length);
    assert.deepEqual((await rename()).changes, { [document(palette).uri]: declaration });
    await service.updateFiles({ [config]: "{}" });
    assert.deepEqual((await rename()).changes, expected);
    await service.deleteFiles([config]);
    assert.deepEqual((await rename()).changes, { [document(palette).uri]: declaration });
    await service.updateFiles({ [config]: "{}" });
    assert.deepEqual((await rename()).changes, { [document(palette).uri]: declaration });
    assert.deepEqual((await diagnose(preview)).items, []);
    assert.deepEqual((await rename()).changes, expected);

    await service.updateFiles({ [preview]: "export const base = 2" });
    assert.deepEqual((await rename()).changes, { [document(palette).uri]: declaration });
});

test("rename and references track an open caller across config exclusion and close", async t => {
    const config = "/p/tsconfig.json";
    const declaration = "/p/index.ts";
    const use = "/p/use.ts";
    const text = "import * as theme from './index'; export const chosen = theme.base";
    const service = await createLanguageService({ cwd: "/p", files: {
        [config]: '{"files":["index.ts","use.ts"]}',
        [declaration]: source,
        [use]: text,
    } });
    t.after(() => service.dispose());
    const target = { textDocument: document(declaration), position: range(source).start };
    const newName = "quantity";
    const rename = () => service.request("textDocument/rename", { ...target, newName });
    const references = () => service.request("textDocument/references", {
        ...target, context: { includeDeclaration: false },
    });
    const edits = { [document(declaration).uri]: [{ range: range(source), newText: newName }] };
    const both = { ...edits, [document(use).uri]: [{ range: range(text), newText: newName }] };
    const callerLocation = { uri: document(use).uri, range: range(text) };
    await service.updateFiles({}, { openFiles: [declaration, use] });
    assert.deepEqual((await rename()).changes, both);
    await service.updateFiles({ [config]: '{"files":["index.ts"]}' });
    assert.deepEqual((await rename()).changes, both);
    assert.deepEqual(await references(), [callerLocation]);
    await service.updateFiles({ [use]: text + "\n" });
    assert.deepEqual(await references(), [callerLocation]);
    await service.updateFiles({}, { openFiles: [declaration] });
    assert.deepEqual((await rename()).changes, edits);
    assert.deepEqual(await references(), []);
});

async function checkCallers(service, active) {
    const target = { textDocument: document(palette), position: range(source).start };
    const newName = "quantity";
    const changes = { [document(palette).uri]: [{ range: range(source), newText: newName }] };
    const references = [];
    if (active) {
        changes[document(preview).uri] = [{ range: range(caller), newText: newName }];
        references.push({ uri: document(preview).uri, range: range(caller) });
    }
    const result = await service.request("textDocument/references", {
        ...target, context: { includeDeclaration: false },
    });
    assert.deepEqual(result, references);
    assert.deepEqual((await service.request("textDocument/rename", { ...target, newName })).changes, changes);
}

test("open callers survive removal of either config without searching dormant siblings", async t => {
    const config = "/preview/tsconfig.json";
    const service = await createLanguageService({ cwd: "/repo", files: { ...files, "/idle/use.ts": caller } });
    t.after(() => service.dispose());
    const openFiles = [palette, preview];
    await service.updateFiles({}, { openFiles });
    await checkCallers(service, true);
    await service.deleteFiles([config]);
    await checkCallers(service, true);
    const report = await service.request("textDocument/diagnostic", { textDocument: document(preview) });
    assert.deepEqual(report.items, []);
    await checkCallers(service, true);
    await service.updateFiles({}, { openFiles: [palette] });
    await checkCallers(service, false);
    await service.updateFiles({}, { openFiles });
    await checkCallers(service, true);
    await service.updateFiles({ [config]: "{}" });
    await checkCallers(service, true);
    await service.deleteFiles(["/palette/tsconfig.json"]);
    await checkCallers(service, true);
    await service.deleteFiles([config]);
    await checkCallers(service, true);
    await service.updateFiles({}, { openFiles: [palette] });
    await checkCallers(service, false);
});

test("open roots share ambient declarations after config removal and drop closed callers", async t => {
    const config = "/p/tsconfig.json";
    const declaration = "/p/shared.d.ts";
    const use = "/p/use.ts";
    const ambient = "declare const base: number;";
    const text = "export const chosen: number = base;";
    const service = await createLanguageService({ cwd: "/p", files: {
        [config]: '{"files":["shared.d.ts","use.ts"]}',
        [declaration]: ambient,
        [use]: text,
        "/p/idle.ts": text,
    } });
    t.after(() => service.dispose());
    const references = () => service.request("textDocument/references", {
        textDocument: document(declaration), position: range(ambient).start, context: { includeDeclaration: false },
    });
    const expected = [{ uri: document(use).uri, range: range(text) }];
    await service.updateFiles({}, { openFiles: [declaration, use] });
    assert.deepEqual(await references(), expected);
    await service.deleteFiles([config]);
    assert.deepEqual(await references(), expected);
    const report = await service.request("textDocument/diagnostic", { textDocument: document(use) });
    assert.deepEqual(report.items, []);
    await service.updateFiles({}, { openFiles: [declaration] });
    assert.deepEqual(await references(), []);
    assert.deepEqual(await service.request("workspace/symbol", { query: "chosen" }), []);
});

test("case-insensitive discovery keeps config directory spelling across rebuilds", async t => {
    const config = "/App/tsconfig.json";
    const declaration = "/App/Index.ts";
    const use = "/App/Use.ts";
    const service = await createLanguageService({ cwd: "/App", caseInsensitive: true, files: {
        [config]: "{}",
        [declaration]: source,
        [use]: "import { base } from '/App/Index'; export const chosen = base;",
    } });
    t.after(() => service.dispose());
    const report = await service.request("textDocument/diagnostic", { textDocument: document(use) });
    assert.deepEqual(report.items, []);

    const target = { textDocument: document(declaration), position: range(source).start };
    const rename = () => service.request("textDocument/rename", { ...target, newName: "quantity" });
    const expected = [document(declaration).uri, document(use).uri];
    assert.deepEqual(Object.keys((await rename()).changes).sort(), expected);
    await service.updateFiles({ [config.toUpperCase()]: "{ }" });
    assert.deepEqual(Object.keys((await rename()).changes).sort(), expected);
});

test("a case-insensitive caller keeps its file URI when its config is removed", async t => {
    const config = "/preview/tsconfig.json";
    const path = "/preview/UsePage.ts";
    const service = await createLanguageService({ cwd: "/repo", caseInsensitive: true, files: {
        [palette]: source,
        "/palette/tsconfig.json": "{}",
        [path]: caller,
        [config]: "{}",
    } });
    t.after(() => service.dispose());
    const target = { textDocument: document(palette), position: range(source).start };
    const uri = document(path).uri;
    const check = async () => {
        const references = await service.request("textDocument/references", {
            ...target, context: { includeDeclaration: false },
        });
        assert.deepEqual(references, [{ uri, range: range(caller) }]);
        const newName = "quantity";
        const edit = await service.request("textDocument/rename", { ...target, newName });
        assert.deepEqual(edit.changes, {
            [document(palette).uri]: [{ range: range(source), newText: newName }],
            [uri]: [{ range: range(caller), newText: newName }],
        });
        const symbols = await service.request("workspace/symbol", { query: "chosen" });
        assert.deepEqual(symbols.map(item => item.location.uri), [uri]);
    };
    await service.updateFiles({}, { openFiles: [palette, path] });
    await check();
    await service.deleteFiles([config.toUpperCase()]);
    await check();
    await service.updateFiles({ [path.toUpperCase()]: caller + "\n" }, {
        openFiles: [palette, path.toLowerCase(), path.toUpperCase()],
    });
    await check();
});
