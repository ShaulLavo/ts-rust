import assert from "node:assert/strict";
import { test } from "node:test";
import { createLanguageService as createCore } from "../core.js";
import { createLanguageService as createWorker, loadModule } from "../node.js";

const link = "/p/node_modules/pkg/index.ts";
const first = "/sources/First.ts";
const second = "/sources/Second.ts";
const main = "/p/main.ts";
const excluded = "/p/excluded.ts";
const source = "export const value = 42;\n";
const uri = path => `file://${path}`;

function project(preserveSymlinks = false) {
    const compilerOptions = { preserveSymlinks, module: "esnext", moduleResolution: "bundler", types: [] };
    return {
        cwd: "/p",
        files: {
            "/p/tsconfig.json": JSON.stringify({ compilerOptions, files: ["main.ts"] }),
            [main]: 'import { value } from "pkg";\nexport const use = value;\n',
            [excluded]: 'export const n: number = "wrong";',
            [link]: source,
            [first]: source,
            [second]: source,
        },
    };
}

async function definition(service) {
    const result = await service.request("textDocument/definition", {
        textDocument: { uri: uri(main) }, position: { line: 1, character: 20 },
    });
    assert.equal(result.length, 1);
    return result[0].uri;
}

async function diagnosticCodes(service, path) {
    const result = await service.request("textDocument/diagnostic", { textDocument: { uri: uri(path) } });
    return result.items.map(item => item.code);
}

for (const preserveSymlinks of [false, true]) {
    test(`queued definitions follow same-text link changes with preserveSymlinks=${preserveSymlinks}`, async t => {
        const service = await createCore(await loadModule(), project(preserveSymlinks));
        const expected = target => uri(preserveSymlinks ? link : target);
        t.after(() => service.dispose());
        await service.updateFiles({}, { canonicalPaths: { [link]: first } });
        const before = definition(service);
        const canonicalPaths = { [link]: second };
        const change = service.updateFiles({}, { canonicalPaths });
        canonicalPaths[link] = first;
        const after = definition(service);
        assert.deepEqual(await Promise.all([before, change, after]), [expected(first), undefined, expected(second)]);

        await service.deleteFiles([second]);
        assert.equal(await definition(service), uri(link));
        await service.updateFiles({ [second]: source });
        assert.equal(await definition(service), expected(second));
        await service.deleteFiles([link]);
        assert.deepEqual(await diagnosticCodes(service, main), [2307]);
        await service.updateFiles({ [link]: source }, { openFiles: [] });
        assert.equal(await definition(service), expected(second));

        await service.deleteFiles([second]);
        await service.updateFiles({}, { canonicalPaths: {} });
        await service.updateFiles({ [second]: source });
        assert.equal(await definition(service), uri(link));
    });
}

test("Node resolves folded links to the supplied spelling and rejects conflicting identities atomically", async t => {
    const service = await createWorker({ ...project(), caseInsensitive: true });
    const alias = link.toUpperCase();
    t.after(() => service.dispose());
    await service.updateFiles({}, { canonicalPaths: { [link]: first, [alias]: first.toLowerCase() } });
    assert.equal(await definition(service), uri(first));
    const changes = { [main]: "" };
    await assert.rejects(service.updateFiles(changes, { canonicalPaths: { [link]: first, [alias]: second } }), /conflicting/);
    await assert.rejects(service.updateFiles(changes, { canonicalPaths: { [alias]: first, [first]: second } }), /canonical/);
    await assert.rejects(service.updateFiles(changes, { canonicalPaths: { [link]: "relative.ts" } }), /absolute/);
    await assert.rejects(service.updateFiles(changes, { openFiles: ["relative.ts"] }), /absolute/);
    assert.equal(await definition(service), uri(first));
    await service.deleteFiles([first.toUpperCase()]);
    assert.equal(await definition(service), uri(link));
    await service.updateFiles({ [first]: source }, { canonicalPaths: { [alias]: second.toLowerCase() } });
    assert.equal(await definition(service), uri(second));
});

async function checkMembership(t, service, path) {
    const diagnostics = () => diagnosticCodes(service, excluded);
    t.after(() => service.dispose());
    await assert.rejects(diagnostics(), /not part of the program/);
    const openFiles = [path];
    const open = service.updateFiles({}, { openFiles });
    openFiles.length = 0;
    const linked = service.updateFiles({}, { canonicalPaths: { [link]: first } });
    const whileOpen = diagnostics();
    const close = service.updateFiles({}, { openFiles: [] });
    const closed = assert.rejects(diagnostics(), /not part of the program/);
    const [, , codes] = await Promise.all([open, linked, whileOpen, close, closed]);
    assert.deepEqual(codes, [2322]);
    assert.equal(await definition(service), uri(first));
}

test("core snapshots open files and queues closing an excluded source after its request", async t => {
    await checkMembership(t, await createCore(await loadModule(), project()), excluded);
});

test("Node forwards open file changes independently of link changes", async t => {
    const service = await createWorker({ ...project(), caseInsensitive: true });
    await checkMembership(t, service, excluded.toUpperCase());
});

test("queued renames keep the document URI supplied at invocation", async t => {
    const a = "/p/a.ts";
    const b = "/p/b.ts";
    const files = { "/p/tsconfig.json": "{}", [a]: "export const first = 1;", [b]: "export const second = 2;" };
    const service = await createCore(await loadModule(), { cwd: "/p", files });
    t.after(() => service.dispose());

    const textDocument = { uri: uri(a) };
    const rename = newName => service.request("textDocument/rename", {
        textDocument, position: { line: 0, character: 14 }, newName,
    });
    const firstEdit = rename("newFirst");
    textDocument.uri = uri(b);
    const secondEdit = rename("newSecond");
    const edits = await Promise.all([firstEdit, secondEdit]);
    assert.deepEqual(edits.map(edit => Object.keys(edit.changes)), [[uri(a)], [uri(b)]]);
});
