import { test } from "node:test";
import assert from "node:assert/strict";
import { loadModule } from "../node.js";
import { createLanguageService } from "../core.js";

const east = "/east/src/page.ts";
const west = "/west/src/page.ts";
const strict = '{"compilerOptions":{"strict":true},"include":["src/**/*.ts"]}';
const loose = '{"compilerOptions":{"strict":false},"include":["src/**/*.ts"]}';
const implicit = "export function price(input) {return input}";
const excluded = "/east/excluded.ts";
const source = 'export const value: number = "changed"';
const files = {
    "/east/tsconfig.json": loose,
    "/west/tsconfig.json": strict,
    [east]: implicit,
    [west]: implicit,
    [excluded]: source,
};

async function workspace(t, options = {}) {
    const module = await loadModule();
    const service = await createLanguageService(module, { cwd: "/repo", files, ...options });
    t.after(() => service.dispose());
    return service;
}

async function codes(service, path) {
    const response = await service.request("textDocument/diagnostic", {
        textDocument: { uri: "file://" + path },
    });
    return response.items.filter(item => item.severity === 1).map(item => item.code);
}

test("sibling configs follow the requested document outside the starting directory", async t => {
    const service = await workspace(t);
    assert.deepEqual(await codes(service, east), []);
    assert.deepEqual(await codes(service, west), [7006]);
    assert.deepEqual(await codes(service, east), []);
    await service.updateFiles({ "/east/tsconfig.json": strict });
    assert.deepEqual(await codes(service, east), [7006]);
    await service.updateFiles({ [west]: source });
    assert.deepEqual(await codes(service, west), [2322]);
    assert.deepEqual(await codes(service, east), [7006]);
});

test("nested configs take precedence and recover after a malformed update", async t => {
    const config = "/east/src/tsconfig.json";
    const service = await workspace(t);
    assert.deepEqual(await codes(service, east), []);
    await service.updateFiles({ [config]: '{"compilerOptions":{"strict":true}}' });
    assert.deepEqual(await codes(service, east), [7006]);
    await service.updateFiles({ [config]: "{" });
    await assert.rejects(codes(service, east), error => !!error.data?.diagnostics?.length);
    assert.deepEqual(await codes(service, west), [7006]);
    await service.deleteFiles([config]);
    assert.deepEqual(await codes(service, east), []);
});

test("opening an excluded source can change its project without a text edit", async t => {
    const service = await workspace(t);
    const outside = error => error.data?.outsideProject === true;
    await assert.rejects(codes(service, excluded), outside);
    await service.updateFiles({}, { openFiles: [excluded] });
    assert.deepEqual(await codes(service, excluded), [2322]);
    await service.updateFiles({ [east]: source });
    assert.deepEqual(await codes(service, excluded), [2322]);
    await service.updateFiles({}, { openFiles: [] });
    await assert.rejects(codes(service, excluded), outside);
});

test("open files cannot expand an explicit root list", async t => {
    const service = await workspace(t, { args: [east] });
    await service.updateFiles({}, { openFiles: [excluded] });
    await assert.rejects(codes(service, excluded), /not part of the program/);
});

test("unconfigured files can be queried outside the initial directory", async t => {
    const service = await workspace(t, { files: { [east]: source, [west]: source } });
    assert.deepEqual(await codes(service, east), [2322]);
    assert.deepEqual(await codes(service, west), [2322]);
});

test("case-sensitive containment keeps a sibling with different spelling outside cwd", async t => {
    const sibling = "/Repo/b.ts";
    const service = await workspace(t, { files: { "/repo/a.ts": implicit, [sibling]: source } });
    assert.deepEqual(await codes(service, sibling), [2322]);
});

async function symbols(service, query) {
    const items = await service.request("workspace/symbol", { query });
    return items.map(symbol => symbol.name);
}

test("workspace symbols reselect an inferred project outside cwd after an edit", async t => {
    const service = await workspace(t, { files: { [east]: "export class Circle {}" } });
    assert.deepEqual(await codes(service, east), []);
    await service.updateFiles({ [east]: "export class Square {}" });
    assert.deepEqual(await symbols(service, "Square"), ["Square"]);
    assert.deepEqual(await symbols(service, "Circle"), []);
    await service.updateFiles({ "/east/tsconfig.json": strict });
    assert.deepEqual(await symbols(service, "Square"), ["Square"]);
    await service.deleteFiles([east, "/east/tsconfig.json"]);
    assert.deepEqual(await symbols(service, "Square"), []);
});

test("an excluded open file keeps one symbol across spelling and text changes until close", async t => {
    const service = await workspace(t, { caseInsensitive: true });
    await service.updateFiles({ [excluded]: "export class Circle {}" }, { openFiles: [excluded] });
    assert.deepEqual(await codes(service, excluded), []);
    assert.deepEqual(await codes(service, excluded.toUpperCase()), []);
    assert.deepEqual(await symbols(service, "Circle"), ["Circle"]);
    await service.updateFiles({ [excluded]: "export class Square {}" });
    assert.deepEqual(await symbols(service, "Square"), ["Square"]);
    await service.updateFiles({}, { openFiles: [] });
    assert.deepEqual(await symbols(service, "Square"), []);
});

test("a malformed sibling config does not discard other symbol searches or prevent recovery", async t => {
    const config = "/east/tsconfig.json";
    const service = await workspace(t, { files: {
        [east]: "export class Circle {}",
        [west]: "export class Square {}",
    } });
    assert.deepEqual(await codes(service, east), []);
    assert.deepEqual(await codes(service, west), []);
    await service.updateFiles({ [config]: "{" });
    assert.deepEqual(await symbols(service, "Square"), ["Square"]);
    await assert.rejects(codes(service, east), error => !!error.data?.diagnostics?.length);
    await service.updateFiles({ [config]: strict, [east]: "export class Triangle {}" });
    assert.deepEqual(await symbols(service, "Triangle"), ["Triangle"]);
    assert.deepEqual(await symbols(service, "Square"), ["Square"]);
});

test("workspace symbols keep an open source when a config edit excludes it", async t => {
    const path = "/p/use.ts";
    const config = "/p/tsconfig.json";
    const service = await workspace(t, { cwd: "/p", files: {
        [config]: '{"files":["index.ts","use.ts"]}',
        "/p/index.ts": "export const base = 1;",
        [path]: "export class Circle {}",
    } });
    await service.updateFiles({}, { openFiles: [path] });
    assert.deepEqual(await codes(service, path), []);
    assert.deepEqual(await symbols(service, "Circle"), ["Circle"]);
    await service.updateFiles({ [config]: '{"files":["index.ts"]}' });
    assert.deepEqual(await symbols(service, "Circle"), ["Circle"]);
    await service.updateFiles({ [path]: "export class Square {}" });
    assert.deepEqual(await symbols(service, "Square"), ["Square"]);
    await service.updateFiles({}, { openFiles: [] });
    assert.deepEqual(await symbols(service, "Square"), []);
});

test("workspace symbols are empty after deleting the last inferred source at the root", async t => {
    const path = "/a.ts";
    const service = await workspace(t, { cwd: undefined, files: { [path]: "export class Circle {}" } });
    assert.deepEqual(await codes(service, path), []);
    assert.deepEqual(await symbols(service, "Circle"), ["Circle"]);
    await service.deleteFiles([path]);
    assert.deepEqual(await symbols(service, "Circle"), []);
    await service.updateFiles({ "/package.json": "{}" });
    assert.deepEqual(await symbols(service, "Circle"), []);
    await service.updateFiles({ [path]: "export class Square {}" });
    assert.deepEqual(await symbols(service, "Square"), ["Square"]);
});

test("a configured workspace with no matching inputs still reports its configuration error", async t => {
    const service = await workspace(t, { cwd: "/p", files: {
        "/p/tsconfig.json": '{"include":["missing/*.ts"]}',
        "/p/index.ts": "export class Circle {}",
    } });
    await assert.rejects(symbols(service, "Circle"), error => error.data?.diagnostics?.[0]?.code === 18003);
});
