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
