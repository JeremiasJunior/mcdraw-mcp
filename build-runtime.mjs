// Only publish the whole runtime after a successful build. Sessions must
// never load a mixture of files while tsc replaces the previous output.
import { build } from "esbuild";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

const {
  outputFiles: [bundle],
} = await build({
  entryPoints: ["src/runtime.ts"],
  bundle: true,
  write: false,
  packages: "external",
  format: "esm",
  platform: "node",
  target: "node22",
});
const target = "dist/runtime.mjs";
const previous = await readFile(target).catch((error) => {
  if (error.code !== "ENOENT") throw error;
});
if (!previous?.equals(bundle.contents)) {
  const temp = target + "." + randomUUID();
  try {
    await writeFile(temp, bundle.contents, { flag: "wx" });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}
