import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { createLanguageService as createWorkerService, loadModule } from "../node.js";
import { createLanguageService, runTsc } from "../core.js";

function unsigned(value) {
    const bytes = [];
    do {
        const byte = value & 0x7f;
        value >>>= 7;
        bytes.push(value ? byte | 0x80 : byte);
    } while (value);
    return bytes;
}

function signed(value) {
    const bytes = [];
    let more;
    do {
        const byte = value & 0x7f;
        value >>= 7;
        more = !((value === 0 && !(byte & 0x40)) || (value === -1 && (byte & 0x40)));
        bytes.push(more ? byte | 0x80 : byte);
    } while (more);
    return bytes;
}

const encoder = new TextEncoder();
const string = value => unsigned(encoder.encode(value).length).concat(Array.from(encoder.encode(value)));
const section = (id, bytes) => [id].concat(unsigned(bytes.length), bytes);
const address = 0x8000_0010;

function fixtureModule(response, base = address, serviceBody = [0, 0x0b]) {
    const imports = [
        { module: "ts_host", name: "fs", parameters: [0x7f, 0x7f, 0x7f], results: [0x7f] },
        { module: "ts_host", name: "fs_take", parameters: [0x7f], results: [] },
        { module: "wasi_snapshot_preview1", name: "fd_write", parameters: [0x7f, 0x7f, 0x7f, 0x7f], results: [0x7f] },
        { module: "wasi_snapshot_preview1", name: "clock_time_get", parameters: [0x7f, 0x7e, 0x7f], results: [0x7f] },
        { module: "wasi_snapshot_preview1", name: "args_sizes_get", parameters: [0x7f, 0x7f], results: [0x7f] },
        { module: "wasi_snapshot_preview1", name: "fd_fdstat_get", parameters: [0x7f, 0x7f], results: [0x7f] },
    ];
    const functions = [
        { name: "ts_input", parameters: [0x7f], results: [0x7f], value: base | 0 },
        { name: "ts_run", parameters: [], results: [0x7f], value: 0 },
        { name: "ts_output", parameters: [], results: [0x7f], value: (base + 1024) | 0 },
        { name: "ts_output_len", parameters: [], results: [0x7f], value: encoder.encode(response).length },
        { name: "ts_service", parameters: [], results: [] },
    ];
    const types = unsigned(imports.length + functions.length).concat(imports.concat(functions).flatMap(entry =>
        [0x60].concat(unsigned(entry.parameters.length), entry.parameters, unsigned(entry.results.length), entry.results)));
    const imported = unsigned(imports.length).concat(imports.flatMap((entry, index) =>
        string(entry.module).concat(string(entry.name), [0], unsigned(index))));
    const bodies = functions.map(entry => {
        const body = entry.value === undefined ? serviceBody : [0, 0x41].concat(signed(entry.value), [0x0b]);
        return unsigned(body.length).concat(body);
    });
    const exports = unsigned(functions.length + 1).concat(string("memory"), [2, 0], functions.flatMap((entry, index) =>
        string(entry.name).concat([0], unsigned(imports.length + index))));
    const data = [1, 0, 0x41].concat(signed((base + 1024) | 0), [0x0b], string(response));
    return new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0].concat(
        section(1, types), section(2, imported),
        section(3, unsigned(functions.length).concat(functions.flatMap((_, index) => unsigned(imports.length + index)))),
        section(5, [1, 1].concat(unsigned(Math.ceil((base + 2048) / 65_536)), unsigned(65_536))),
        section(7, exports), section(10, unsigned(bodies.length).concat(bodies.flat())), section(11, data),
    )));
}

test("WASI and host imports interpret signed wasm32 pointers as unsigned addresses", t => {
    const module = fixtureModule("[]");
    const OriginalInstance = WebAssembly.Instance;
    let instance;
    let imports;
    let output = "";
    WebAssembly.Instance = function (module, supplied) {
        imports = supplied;
        instance = new OriginalInstance(module, supplied);
        return instance;
    };
    try {
        assert.deepEqual(runTsc(module, { args: ["/high.ts"], diagnosticsJson: true, fs: {
            readFile(path) { assert.equal(path, "/high.ts"); return "high"; },
        }, stdout: bytes => output += new TextDecoder().decode(bytes) }), { exitCode: 0, diagnostics: [] });
        const signedAddress = address | 0;
        const path = encoder.encode("/high.ts");
        new Uint8Array(instance.exports.memory.buffer, address, path.length).set(path);
        assert.equal(imports.ts_host.fs(0, signedAddress, path.length), 4);
        imports.ts_host.fs_take((address + 64) | 0);
        assert.equal(new TextDecoder().decode(new Uint8Array(instance.exports.memory.buffer, address + 64, 4)), "high");
        const view = new DataView(instance.exports.memory.buffer);
        view.setUint32(address + 128, address + 64, true);
        view.setUint32(address + 132, 4, true);
        assert.equal(imports.wasi_snapshot_preview1.fd_write(1, (address + 128) | 0, 1, (address + 160) | 0), 0);
        assert.equal(output, "high");
        assert.equal(view.getUint32(address + 160, true), 4);
        assert.equal(imports.wasi_snapshot_preview1.clock_time_get(0, 0n, (address + 192) | 0), 0);
        assert.ok(view.getBigUint64(address + 192, true) > 0n);
        assert.equal(imports.wasi_snapshot_preview1.args_sizes_get((address + 224) | 0, (address + 228) | 0), 0);
        assert.equal(view.getUint32(address + 224, true), 0);
        assert.equal(imports.wasi_snapshot_preview1.fd_fdstat_get(1, (address + 256) | 0), 0);
    } catch (error) {
        if (!instance && error instanceof RangeError) { t.skip(`large virtual WASM memory unavailable: ${error.message}`); return; }
        throw error;
    } finally { WebAssembly.Instance = OriginalInstance; }
});

test("service input and output pointers above 2 GiB are unsigned", async () => {
    const service = await createLanguageService(fixtureModule('{"result":null}'));
    try { assert.equal(await service.request("textDocument/hover", {}), null); }
    finally { await service.dispose(); }
});

test("a compiler-only module reports how to enable the service", async () => {
    const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    await assert.rejects(createLanguageService(module), /WASM_LSP=1/);
    await assert.rejects(createWorkerService({ wasm: module }), /WASM_LSP=1/);
});

test("an explicit service module leaves the browser compiler cache intact", async () => {
    const browser = await import("../browser.js");
    const compiler = await browser.loadModule(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const service = await browser.createLanguageService({
        wasm: await loadModule(),
        files: { "/index.ts": 'const count: number = "one";' },
    });
    try {
        const reply = await service.request("textDocument/diagnostic", {
            textDocument: { uri: "file:///index.ts" },
        });
        assert.deepEqual(reply.items.map(item => item.code), [2322]);
        assert.equal(await browser.loadModule(), compiler);
    } finally {
        await service.dispose();
    }
});

test("a failed stack check rejects queued calls and ends a service without JSPI", async t => {
    const instantiate = t.mock.method(WebAssembly, "instantiate");
    const service = await createLanguageService(await loadModule(), { jspi: false });
    try {
        const instance = await instantiate.mock.calls[0].result;
        // goport_cell checks that the first KiB still reads as zero after each call.
        new Uint8Array(instance.exports.memory.buffer)[1023] = 1;
        const [edit, queued] = await Promise.allSettled([
            service.updateFiles({ "/a.ts": "export const n = 1;" }),
            service.request("textDocument/diagnostic", { textDocument: { uri: "file:///a.ts" } }),
        ]);
        assert.equal(edit.status, "rejected");
        assert.equal(edit.reason.fatal, true);
        assert.match(edit.reason.stderr, /exhausted its stack/);
        assert.equal(queued.reason, edit.reason);
        await assert.rejects(service.deleteFiles(["/a.ts"]), error => error === edit.reason);
    } finally { await service.dispose(); }
});

test("a trapped service rejects all pending requests and releases the Node worker", async t => {
    const terminate = t.mock.method(Worker.prototype, "terminate");
    // Set a flag at address zero on initialization, then trap on any later call.
    const wasm = fixtureModule('{"result":null}', 16, [
        0, 0x41, 0, 0x2d, 0, 0,     // i32.load8_u(0)
        0x04, 0x40, 0x00, 0x0b,      // if unreachable end
        0x41, 0, 0x41, 1, 0x3a, 0, 0, 0x0b, // i32.store8(0, 1)
    ]);
    const service = await createWorkerService({ wasm });
    try {
        const [first, second] = await Promise.allSettled([
            service.request("textDocument/hover"),
            service.request("textDocument/definition"),
        ]);
        assert.equal(first.status, "rejected");
        assert.equal(first.reason.fatal, true);
        assert.equal(second.reason, first.reason);
        await assert.rejects(service.deleteFiles(["/a.ts"]), error => error === first.reason);
        assert.equal(terminate.mock.callCount(), 1);
    } finally { await service.dispose(); }
    assert.equal(terminate.mock.callCount(), 1);
});
