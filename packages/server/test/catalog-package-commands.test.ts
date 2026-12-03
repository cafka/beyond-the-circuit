import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));

function read(relativePath: string): string {
  return readFileSync(resolve(projectRoot, relativePath), "utf8");
}

function packageJson(relativePath: string): { scripts: Record<string, string> } {
  return JSON.parse(read(relativePath)) as { scripts: Record<string, string> };
}

describe("catalog package command wiring", () => {
  it("routes focused deterministic catalog validation through property-excluding configs", () => {
    const root = packageJson("package.json");
    const server = packageJson("packages/server/package.json");
    const shared = packageJson("packages/shared/package.json");
    const web = packageJson("packages/web/package.json");

    expect(root.scripts["test:catalog"]).toBe(
      "npm run test:catalog -w @btc/shared && npm run test:catalog -w @btc/server && npm run test:catalog -w @btc/web",
    );
    for (const workspace of [server, shared, web]) {
      expect(workspace.scripts["test:catalog"]).toContain("vitest.catalog.config.ts");
    }

    for (const configPath of [
      "packages/server/vitest.catalog.config.ts",
      "packages/shared/vitest.catalog.config.ts",
      "packages/web/vitest.catalog.config.ts",
    ]) {
      expect(read(configPath)).toContain("property.test");
    }
    expect(read("packages/server/vitest.catalog.config.ts")).toContain("test/integracion-real/**");
  });

  it("keeps the fail-closed real entry seam outside routine tests, hooks, and checkpoints", () => {
    const root = packageJson("package.json");
    const server = packageJson("packages/server/package.json");
    const realCommand = "e2e:catalog:real";

    expect(root.scripts[realCommand]).toBe("npm run e2e:catalog:real -w @btc/server --");
    expect(server.scripts[realCommand]).toBe("tsx scripts/catalog-real-e2e.ts");

    const routineConfiguration = [
      root.scripts.test,
      root.scripts.e2e,
      read("scripts/validar.ps1"),
      read("scripts/punto-control.ps1"),
      read(".kiro/hooks/task-checks.json"),
    ].join("\n");
    expect(routineConfiguration).not.toContain(realCommand);
    expect(routineConfiguration).not.toContain("catalog-real-e2e.ts");
  });

  it("rejects the real command before loading a runtime when admission inputs are missing", () => {
    const entry = resolve(projectRoot, "packages/server/scripts/catalog-real-e2e.ts");
    const tsx = resolve(projectRoot, "node_modules/tsx/dist/cli.mjs");
    const withoutInputs = spawnSync(process.execPath, [tsx, entry], { encoding: "utf8" });
    expect(withoutInputs.status).toBe(2);
    expect(withoutInputs.stderr).toContain("--manifest");
    expect(withoutInputs.stderr).toContain("--review");
    expect(withoutInputs.stderr).toContain("--authorization");
    expect(withoutInputs.stderr).toContain("No result was labeled real");
  });
});
