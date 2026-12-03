import { resolve } from "node:path";
import { init, readStepFile, triangulate, writeGlbFile } from "opencascade-tools";

function flags(values: readonly string[]): Map<string, string> {
  const parsed = new Map<string, string>();
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index];
    const value = values[index + 1];
    if (key === undefined || value === undefined || !key.startsWith("--") || value.startsWith("--")) throw new Error("Expected --flag value pairs");
    parsed.set(key, value);
  }
  return parsed;
}

async function main(): Promise<void> {
  // This worker contains no networking code and receives only private-workspace file paths.
  const input = flags(process.argv.slice(2));
  const inputPath = input.get("--input");
  const outputPath = input.get("--output");
  if (inputPath === undefined || outputPath === undefined) throw new Error("Missing --input or --output");
  const oc = await init();
  const document = readStepFile(oc, resolve(inputPath));
  triangulate(oc, document.get(), 0.2, false, 0.5, false);
  writeGlbFile(oc, document, resolve(outputPath));
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "STEP conversion failed"}\n`);
  process.exitCode = 1;
});
