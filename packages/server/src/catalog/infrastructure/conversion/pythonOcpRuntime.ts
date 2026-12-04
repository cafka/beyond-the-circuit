import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  PYTHON_OCP_INSTALL_COMMAND,
  PYTHON_OCP_PACKAGE_VERSION,
  type PythonOcpRuntime,
} from "../../application/groupedRealCycleSupport";

/** Detects the pinned local cadquery-ocp runtime. Probe output is parsed as data and never executed. */
export async function detectPythonOcpRuntime(input: {
  readonly requirementsPath: string;
  readonly cwd: string;
  readonly configuredPython?: string | undefined;
}): Promise<PythonOcpRuntime> {
  const requirements = (await readFile(input.requirementsPath, "utf8")).trim();
  if (requirements !== `cadquery-ocp==${PYTHON_OCP_PACKAGE_VERSION}`) {
    throw new Error(`Pinned Python conversion requirements differ from cadquery-ocp==${PYTHON_OCP_PACKAGE_VERSION}`);
  }
  const configured = input.configuredPython?.trim();
  const candidates = configured === undefined || configured.length === 0
    ? [{ command: "py", arguments: ["-3"] }, { command: "python", arguments: [] }, { command: "python3", arguments: [] }]
    : [{ command: configured, arguments: [] as string[] }];
  const probe = [
    "-c",
    "import json,sys; from importlib.metadata import version; import OCP; print(json.dumps({'executable':sys.executable,'version':version('cadquery-ocp')}))",
  ];
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, [...candidate.arguments, ...probe], {
      cwd: input.cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      shell: false,
    });
    if (result.status !== 0 || result.error !== undefined) continue;
    try {
      const parsed = JSON.parse(result.stdout.trim()) as { executable?: unknown; version?: unknown };
      if (typeof parsed.executable === "string" && parsed.executable.length > 0
          && parsed.version === PYTHON_OCP_PACKAGE_VERSION) {
        return { executablePath: parsed.executable, launcherArguments: [], packageVersion: PYTHON_OCP_PACKAGE_VERSION };
      }
    } catch {
      // Try the next local launcher.
    }
  }
  throw new Error(`Python cadquery-ocp ${PYTHON_OCP_PACKAGE_VERSION} is required. Install exactly with: ${PYTHON_OCP_INSTALL_COMMAND}`);
}
