# Beyond the Circuit

**KiroWeen 2026 · Frankenstein**

Beyond the Circuit is an educational electronics application that connects a photograph of a circuit board to its technical documentation and an interactive representation of its hardware. The goal is to help learners understand what is on a PCB, where its components are located, and what those components do — while making the limits of the available evidence visible.

The application accepts camera images or uploaded photographs, identifies the board with Google Gemini, and uses the resulting identity to guide document discovery and catalog analysis. A versioned catalog brings together geometry, component information, source references and educational cards.

## Why Frankenstein?

Electronics manufacturers do not publish a universal, standardized set of technical resources. One board may have a STEP assembly, another may have ECAD design files, and another may offer only datasheets, drawings or photographs. Beyond the Circuit brings these heterogeneous pieces together into one evidence-aware representation.

The Frankenstein theme is therefore an architectural choice: assemble useful knowledge from different sources, preserve their provenance, and leave unsupported details unknown rather than inventing them.

## Architecture and processing flow

The npm workspace separates the React frontend, Fastify backend and shared TypeScript/Zod contracts. The backend owns the AI credentials, cost accounting, document retrieval, geometry processing and persistence. SQLite stores identities, evidence, catalog versions and processing records; local artifact storage holds source and model files.

The diagram describes the processing architecture, not a claim that every branch has passed a real end-to-end test.

```mermaid
flowchart TD
    A["Camera / uploaded photograph"] --> B["Gemini: independent identification models"]
    B --> C["Compare candidates / arbitrate conflicts"]
    C --> D["Provisional identity and catalog matching"]
    D --> E["Find and inspect technical sources"]
    E --> F{"Applicable official CAD?"}
    F -->|Yes| G["STEP conversion with Python / OpenCascade"]
    F -->|No| H["Evidence-backed partial geometry"]
    G --> I["Validate geometry and component mappings"]
    H --> I
    E --> J["Resolve documentary evidence"]
    J --> K["Compile bilingual educational cards"]
    I --> L["Versioned SQLite catalog + artifacts"]
    K --> L
    L --> M["React / Three.js interactive viewer"]
```

### Recognition and reconstruction

- **Visual identification:** two Gemini models analyze the same photograph independently. A decision model is used only for a disagreement between exactly two viable candidates. Additional images can refine the same identification; conflicting or missing attributes remain explicit.
- **Official CAD:** applicable manufacturer STEP files are preferred. The grouped CAD runner uses Python and OpenCascade to produce GLB; the backend validates geometry and maps supported components.
- **Partial reconstruction:** when usable CAD is missing, the committed fallback builder produces only geometry supported by documented dimensions and positions. Missing evidence is not replaced with guessed measurements.
- **Design-file extension (reported in the local December 4 build):** KiCad, EAGLE and Gerber/Excellon readers add board outlines, holes, pads, tracks and two-sided artwork. The reported fallback order is official STEP, official design files, documented outline, then a photograph with documented scale. Component heights and board thickness remain unknown unless documented. See the validation status below; this extension was not present in the reviewed remote source snapshot.

## Interactive educational library

The catalog is the application's interactive educational library. Its viewer supports orbiting and zooming a published GLB, front/rear views, component selection and associated educational cards in English and Spanish. Cards separate officially verified facts, other supporting sources, inferences, contradictions and unknowns; an evidence panel exposes the underlying references. Partial coverage is explicitly indicated.

In the reviewed revision, the catalog route accepts a published entry identifier and an optional version. The library is not presented as a fully integrated animated textbook: a separate 3D book was not found in this repository snapshot.

## Technology

| Layer | Implemented technologies |
| --- | --- |
| Frontend | React, TypeScript, Vite, Three.js (GLTFLoader, OrbitControls), i18next |
| Backend | Node.js, Fastify, TypeScript, Google Gen AI SDK |
| Data and contracts | SQLite (node:sqlite), Zod, local artifact store |
| Technical processing | Python 3.12-compatible runtime, cadquery-ocp / OpenCascade, STEP, glTF/GLB, pdf-parse |
| Validation and automation | Vitest, fast-check, Testing Library, PowerShell, Git, Kiro |

## Built with Kiro

The versioned [`.kiro/`](.kiro/) directory records the actual spec-driven development workflow:

- **Specs:** [visual identification](.kiro/specs/visual-identification/), [identification reliability bugfix](.kiro/specs/visual-identification-reliability/), and [documentary analysis and 3D catalog](.kiro/specs/board-documentation-3d-catalog/). Requirements, designs, numbered tasks and acceptance criteria are linked where applicable.
- **Steering:** [architecture.md](.kiro/steering/architecture.md) establishes modularity, evidence and uncertainty rules, secure handling of resources, and limits for paid AI calls. It also prioritizes incremental functional integration.
- **Skill:** [spec-review](.kiro/skills/spec-review/SKILL.md) audits requirements, designs, task dependencies, risks and testability before approval.
- **Hooks:** [task-checks.json](.kiro/hooks/task-checks.json) defines four enabled command hooks. `PreTaskExec` checks the environment, Steering, skill and spec format; `PostTaskExec` runs a validation checkpoint and only publishes when an explicit publication marker exists; `SessionStart` reports the latest local status; `PostFileSave` checks spec formatting without modifying the spec.
- **Execution:** Kiro's task orchestration, implementation assistance and command execution were used to build and integrate the modules. PowerShell scripts handle validation and controlled publication. The MCP settings file is versioned but contains no configured MCP servers.

## Run locally

Install Node.js 22 or later (with `node:sqlite` support), npm and Git. For STEP conversion, install Python 3.12 and the pinned dependency. Commands below use Windows PowerShell from the repository root.

```powershell
npm ci
py -3.12 -m pip install -r packages/server/scripts/requirements-cad-conversion.txt
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). The catalog is at [/catalog](http://localhost:5173/catalog). The default identification mode is simulated; its scenarios use fictional boards and do not call Gemini. To build and serve the application together:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desplegar-local.ps1 -Modo simulado
```

Open [http://localhost:3000](http://localhost:3000). If the project's portable Node installation is present, prepend `$env:Path = "$PWD\.tools\node;$env:Path"` and use `npm.cmd` (or `.\.tools\node\npm.cmd`) instead of `npm`.

Camera capture requires localhost or HTTPS; image upload is available even when a LAN HTTP origin cannot access the camera.

### Real Gemini identification

1. Copy `pruebas-reales/config-real.ejemplo.json` to the ignored local file `pruebas-reales/config-real.json`. Configure available model IDs, rates, enable the real policy, set an approval ID, and choose a nonzero global budget and call limit.
2. Provide `GEMINI_API_KEY` in the backend environment only. Do not commit the key or local configuration.
3. Initialize the budget ledger once, then launch real mode:

```powershell
npm run ledger:init -- pruebas-reales/config-real.json
powershell -ExecutionPolicy Bypass -File scripts\desplegar-local.ps1 -Modo real
```

The ledger initializer refuses to overwrite an existing ledger. The published server entry point enables real Gemini identification separately from catalog retrieval/conversion, whose runtime adapters are disabled by default in the reviewed revision. The grouped CAD script is a separate development/validation entry point requiring its matching local execution records:

```powershell
npm run e2e:catalog:grouped-cad -w @btc/server -- --preflight-only
npm run e2e:catalog:grouped-cad -w @btc/server
```

The first command is an offline structural check, not a live conversion; the second performs real work and must respect the configured scope and limits. Do not commit the local database, artifact files or execution records.

### Developer checks

```powershell
npm run typecheck
npm test
npm run test:catalog
npm run e2e
```

For the project's combined simulated validation, run `powershell -ExecutionPolicy Bypass -File scripts\validar.ps1` (supports `-Forzar` and `-SinE2E`). Other existing scripts are retained:

| Script in `scripts/` | Purpose |
| --- | --- |
| `entorno.ps1`, `verificar-specs.ps1` | Environment and spec checks |
| `punto-control.ps1` | Git diff check, spec check and cached validation |
| `desplegar-local.ps1`, `iniciar.ps1`, `iniciar-real.ps1` | Local simulated/real startup; diagnostic mode is local only |
| `publicar.ps1`, `autorizar-publicacion.ps1` | Validated Git publication and explicit checkpoint marker |

Diagnostics are available via `npm run diagnostico:modelos -w @btc/server`. Local reports are written to `logs/validacion/ultimo-informe.md`, `logs/ultimo-diagnostico.md` and the structured hook/validation logs. These and `data/` are ignored by Git.

## Validation status and limitations

Reviewed source revision: [`9a0257e`](https://github.com/cafka/beyond-the-circuit/commit/9a0257e47aec370406f85392cda5d915eecc271a). The following separates historical evidence from reported local work.

| Evidence | Result and scope |
| --- | --- |
| [December 3 continuity report](CONTINUIDAD.md) | 360 unique passing deterministic/simulated tests across the earlier checkpoint and focused repository suites; not a fresh full-suite run or real catalog acceptance. |
| Grouped CAD preflight | User-run offline preflight passed; later real attempts encountered retrieval authorization and recovery errors. Preflight alone does not prove STEP conversion. |
| Raspberry Pi 5 | A working local model was reported subsequently; the latest local implementation and reproducible end-to-end results were not available in the reviewed remote revision. |
| December 4 ECAD/catalog update | Kiro reported 11 catalog tests, 15 design-file tests and one retry test passing, with no typecheck errors in touched files. Synthetic inputs only; no real-board or network test for this update. |

The local update reports deduplication/version selection and exclusion of empty catalog entries. Altium reading and photo-based geometry were not yet complete in that report; unsupported component heights remained flat. Real-board validation of the design-file fallback, ESP32 and Coral, and visual refinement remain pending confirmation. Manufacturer resources vary by board and revision, so neither complete geometry nor complete educational coverage is guaranteed.

## License

An open-source license has not yet been committed to this repository as of the reviewed revision. Manufacturer CAD, ECAD, photographs and documentation are subject to their own terms; a software license does not grant redistribution rights to those resources.
