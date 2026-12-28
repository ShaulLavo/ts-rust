import assert from "node:assert/strict";
import { test } from "node:test";
import { createLanguageService } from "../node.js";

const path = "/east/main.ts";
const textDocument = { uri: `file://${path}` };
const position = (line, character) => ({ line, character });
const range = (line, start, end) => ({ start: position(line, start), end: position(line, end) });
const config = JSON.stringify({ compilerOptions: { types: [], lib: ["es2022"] }, files: ["main.ts"] });
const capabilities = {
    textDocument: {
        completion: {
            completionItem: {
                documentationFormat: ["markdown"],
                insertReplaceSupport: true,
                snippetSupport: true,
                resolveSupport: { properties: ["detail", "documentation"] },
            },
        },
    },
};

async function open(t, source, otherFiles = {}) {
    const service = await createLanguageService({
        cwd: "/east",
        capabilities,
        files: { [path]: source, "/east/tsconfig.json": config, ...otherFiles },
    });
    t.after(() => service.dispose());
    return service;
}

test("completion details follow the originating file across project switches", async t => {
    const source = [
        "export class Circle {",
        "  /** Area in square units. */",
        "  area(): number { return 1; }",
        "}",
        "const circle = new Circle();",
        "/*🌕*/ circle.ar",
    ].join("\n");
    const service = await open(t, source, {
        "/west/tsconfig.json": config,
        "/west/main.ts": "export class Circle { area(): string { return 'west'; } }",
    });
    const list = await service.request("textDocument/completion", {
        textDocument, position: position(5, "/*🌕*/ circle.ar".length),
    });
    const item = list.items.find(entry => entry.label === "area");
    assert.equal(item.data.fileName, path);
    assert.equal(item.data.position, Buffer.byteLength(source));
    await service.request("textDocument/documentSymbol", { textDocument: { uri: "file:///west/main.ts" } });
    const resolved = await service.request("completionItem/resolve", item);
    assert.equal(resolved.detail, "(method) Circle.area(): number");
    assert.match(resolved.documentation.value, /Area in square units/);
    assert.equal(resolved.documentation.kind, "markdown");
    assert.deepEqual(resolved.textEdit, item.textEdit);
    assert.deepEqual(resolved.data, item.data);
    const snippet = {
        ...item, insertTextFormat: 2, textEdit: { ...item.textEdit, newText: "area($0)" },
        data: { ...item.data, fileName: "/east/lib/../main.ts" },
    };
    const normalized = await service.request("completionItem/resolve", snippet);
    assert.equal(normalized.detail, resolved.detail);
    assert.equal(normalized.insertTextFormat, snippet.insertTextFormat);
    assert.deepEqual(normalized.textEdit, snippet.textEdit);
    const symbols = await service.request("workspace/symbol", { query: "Circ" });
    assert.deepEqual(symbols.map(symbol => symbol.location.uri).sort(), [textDocument.uri, "file:///west/main.ts"]);
    assert.deepEqual(symbols.map(symbol => symbol.location.range), [range(0, 13, 19), range(0, 13, 19)]);
});

test("malformed and stale completion data leave the service usable", async t => {
    const service = await open(t, "/*🌕*/ const point = { x: 1 }; point.x");
    const resolve = data => service.request("completionItem/resolve", { label: "x", data });
    await assert.rejects(resolve(undefined), { code: -32603, message: "completion item data is nil" });
    await assert.rejects(resolve({ fileName: "main.ts" }), { code: -32603, message: /must be absolute/ });
    for (const offset of [-1, 3, 500]) {
        await assert.rejects(resolve({ fileName: path, name: "x", position: offset }), { code: -32602 });
    }
    await assert.rejects(resolve({
        fileName: path, name: "x", autoImport: { importKind: 0, addAsTypeOnly: 0, importIndex: -1 },
    }), { code: -32602 });
    assert.ok((await service.request("textDocument/documentSymbol", { textDocument })).length);
});

test("prepareRename reports a UTF-16 placeholder and the compiler's refusal", async t => {
    const source = "/*🌕*/ export const café = 1;";
    const service = await open(t, source);
    const start = source.indexOf("café");
    const prepare = character => service.request("textDocument/prepareRename", {
        textDocument, position: position(0, character),
    });
    await assert.rejects(prepare(source.indexOf("1")), { code: -32803, message: /cannot rename/i });
    const expected = { range: range(0, start, start + 4), placeholder: "café" };
    assert.deepEqual(await prepare(start + 1), expected);
    assert.deepEqual(await prepare(source.indexOf("const") + 1), expected);
});

test("workspace symbols work as the first request and reflect edits", async t => {
    const service = await open(t, "export class Circle {}");
    const search = query => service.request("workspace/symbol", { query });
    assert.deepEqual((await search("Crc")).map(symbol => symbol.name), ["Circle"]);
    await service.updateFiles({ [path]: "export class Square {}" });
    assert.deepEqual(await search("Crc"), []);
    assert.deepEqual((await search("Sqr")).map(symbol => symbol.name), ["Square"]);
    await assert.rejects(search(123), { code: -32602 });
});

test("on-type formatting returns the compiler edits and validates formatting options", async t => {
    const source = "const   packed   =   3;";
    const service = await open(t, source);
    const format = (ch, options) => service.request("textDocument/onTypeFormatting", {
        textDocument, position: position(0, source.length), ch, options,
    });
    const options = { tabSize: 2, insertSpaces: true };
    await assert.rejects(format(";"), { code: -32602 });
    await assert.rejects(format(";", { ...options, tabSize: 0 }), { code: -32602 });
    assert.deepEqual(await format("?", options), []);
    assert.deepEqual(await format(";", options), [
        { range: range(0, 5, 8), newText: " " },
        { range: range(0, 14, 17), newText: " " },
        { range: range(0, 18, 21), newText: " " },
    ]);
});

test("code actions keep available fixes alongside unresolved names without an import index", async t => {
    const service = await open(t, [
        "interface Shape { radius: number }",
        "export class Circle implements Shape {}",
        "const circle = new Circle();",
        "export const result = circl;",
    ].join("\n"));
    const report = await service.request("textDocument/diagnostic", { textDocument });
    const spelling = report.items.find(item => item.code === 2552);
    const implementation = report.items.find(item => item.code === 2420);
    assert.ok(spelling && implementation);
    const actions = diagnostics => service.request("textDocument/codeAction", {
        textDocument, range: diagnostics[0].range, context: { diagnostics, only: ["quickfix"] },
    });
    assert.deepEqual(await actions([spelling]), []);
    const mixed = await actions([spelling, implementation]);
    const fix = mixed.find(action => action.title.includes("Shape"));
    assert.ok(fix.edit.changes[textDocument.uri].some(edit => edit.newText.includes("radius")));
    await assert.rejects(service.request("codeAction/resolve", fix), { code: -32601 });
});
