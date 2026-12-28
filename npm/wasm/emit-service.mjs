// The build uses Node's TypeScript stripper so the package needs no npm install.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const root = new URL("./", import.meta.url);
for (const name of readdirSync(root)) {
    if (!name.endsWith(".ts") || name.endsWith(".d.ts")) continue;
    const source = readFileSync(new URL(name, root), "utf8");
    writeFileSync(new URL(name.replace(/\.ts$/, ".js"), root), stripTypeScriptTypes(source));
}
