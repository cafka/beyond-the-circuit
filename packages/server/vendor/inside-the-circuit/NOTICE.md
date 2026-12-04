# Inside the Circuit (ITC) board-library: vendored files

Beyond the Circuit reuses part of the Inside the Circuit `experiments/board-library` code, with the project
owner's explicit authorization, to read native ECAD designs and rebuild board surfaces and component volumes.
The files under `board-library/` are byte-for-byte copies; `packages/server/scripts/vendor-itc.ps1` copies and
verifies them. Do not edit them here. Changes belong upstream, followed by a new pin in `VENDOR.json`.

| Item | Value |
| --- | --- |
| Repository | https://github.com/cafka/inside-the-circuit-demo.git |
| Commit | `18c0dda52ce54ea7f2ba1950ca0b662f4d7b4a82` (branch `main`, same as `origin/main` in the local clone) |
| License | MIT, "Copyright (c) 2026 cafka and Inside the Circuit contributors". Full text: [LICENSE](LICENSE), copied from the repository root at the commit above. |
| Upstream notices | [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (copied from the same commit) |

The MIT permission notice and copyright line in `LICENSE` must stay with every copy or substantial portion of
this code.

## Third-party provenance recorded by ITC

From `board-library/ecad-readers/provenance.json` (delivery "User-supplied ECAD backups 2026-11-28";
`sourceAssetsRedistributed: false`, `historicalResultsNotRerun: true`). Each reader was extracted from a
user-supplied script, with standalone examples and output-name assumptions removed:

| Integrated as | Original script | Original SHA-256 |
| --- | --- | --- |
| `altium.py` | `altium_nano_esp32_prueba_real/altium_reader_subset.py` | `4c2400a27726030334fa86778a82e5ecb797de9581273fdd07f472291c957f09` |
| `kicad.py` | `kicad_geometria_11_placas/kicad_contour_generic.py` | `df2c8031df1a27058ec2b94a6eb616d30d33fc381021296d140c67ba029fa506` |
| `excellon.py` | `respaldo_ecad_gerber_20261128/pcb_profile.py` | `626e0d454fbe4a3334f1856b51551104753d95f6953ea405d3cb21eb95874de2` |
| `gerber.py` | `respaldo_ecad_gerber_20261128/gerber_layers.py` | `c58a4a44d6ee660d15b673cd57dac6379f8e9d1b7a6e4557b6648b7d17b9ae61` |
| `eagle.py` | `Inside_the_Circuit_respaldo_ECAD_2026-11-28/Inside_the_Circuit_ECAD/original/render_pcb.py` | `37a09bd225571d7ffb8e0cfa176b9c034686c76b400a5c05a8220c84c049df47` |
| `compose.py` | `nano_esp32_ensamblaje_combinado/compose_registered.py` | `b61ae0308877796cf8cecdb2bbe17a0538633ba0b8c34fc37ed0aee597b5023b` |

From `board-library/physical_recovery/provenance.json` (origin `user_supplied_external_laboratory`):
`registration.py` adapts `registro.py` (archive `ITC_algoritmo_generico.zip`, SHA-256
`a51d7fc5815b4e1c588336beff0bb4ba2cf09a02c90921aeced7389d07a67897`, member SHA-256
`93eba438bef034ca731c7cfd5c2713dc9940219a9efe1527165401cbd9bc52dd`); `extract_dimensions.py` and `pdf_adapter.py`
adapt files from `ITC_dimensiones_codigo_y_pruebas.zip` (SHA-256
`49f7957cc31e190b242741a885e40e2509ffeb97fd7987adedb8770e6b093f38`; member SHA-256
`7f21e916960144c253a00fa344cd6d4ee1fad3e01f79aae73dbc023eb4fa5399` and
`65ed1682e6a149761c98bd3bf6fb7fd7af6f39d15ff1ac2925ce9046cddb5f73`). `physical_recovery/dimensiones.json` is an
external documented-package registry (see `dimension-registry-provenance.json`: archive
`ITC_algoritmo_generico.zip`, registry SHA-256 `4accd8a7cbb40bcf18c656f104ceb5b60c118a03cda8eb70f7899737df3f67ca`);
it holds package-family envelopes, not a board profile, and its limits apply: family envelopes are not exact
variant solids.

## KiCad libraries

`local-ecad-components.py` can match installed KiCad footprint/3D libraries (CC-BY-SA-4.0 with the KiCad library
exception, https://www.kicad.org/libraries/license/). The libraries are not vendored. They are used only when the
`ITC_KICAD_FOOTPRINT_DIR` and `ITC_KICAD_MODEL_DIR` environment variables point to an existing local copy. Matches
are compatible land patterns, never an exact manufacturer model or an electrical identity.

## Not vendored

The ITC application layer that the three `.mjs` entry points import (`catalog.mjs`, `glb.mjs`, `pipeline.mjs`,
`discovery.mjs`, `web-discovery.mjs`, `technical-recovery.mjs`, `operation-control.mjs`, `physical-entity.mjs`,
`kicad-environment.mjs`) and the ITC per-board catalog data and coordinates. Those `.mjs` files are kept as the
reference orchestration; Beyond the Circuit runs the Python scripts through its own TypeScript adapter
(`packages/server/src/catalog/infrastructure/ecad/`).

## Visual post-processing files (same commit, same MIT license)

The project owner also authorized reuse of the ITC visual enrichment code. `vendor-itc.ps1` copies these files
byte for byte from the pinned commit (list also in `VENDOR.json` under `visual_postprocess`):

- `board-library/`: `enrichment.mjs`, `cad-graphics-enrichment.mjs`, `extract-graphics-source.py`,
  `extract-surface-markings.py`, `verify-graphics-frame.py`, `prepare-board-surfaces.py`, `surface-markings.mjs`,
  `presentation-geometry.mjs`, `appearance.mjs`, `final-appearance.mjs`, `source-visual-finish.mjs`,
  `surface-finishes.mjs`, `material-library.mjs`, `material-library.json`, `visual-profile.json`,
  `material-policy.json`, `native-ecad-appearance.py`; transitive: `enrichment-policy.json`,
  `prepare-physical-details.py`, `glb.mjs`.
- `cad-viewer/`: `metal-materials.mjs`, `metal-profile.json`, `metal-polished-profile.json` (kept as a sibling of
  `board-library/` so the relative imports in `appearance.mjs` stay valid).

How they are used (`packages/server/src/catalog/application/postprocess/`):

- The Python scripts run unchanged in a private temporary directory: `extract-graphics-source.py`,
  `extract-surface-markings.py`, `verify-graphics-frame.py`, `prepare-board-surfaces.py` (with
  `prepare-physical-details.py`, `register-named-ecad.py`, `register-ecad.py`, `ecad-geometry.py`) and
  `ecad-readers/common.py` for the design read.
- `glb.mjs` (`inspectGLB`) and `source-visual-finish.mjs` are imported unchanged by Node.
- The finish tables, lighting and metal studio are read as data from `visual-profile.json`,
  `material-library.json`, `cad-viewer/metal-profile.json` and `cad-viewer/metal-polished-profile.json`, merged in the
  same order as `appearance.mjs`. Only the `finishes`, `environment` and `grain` members of the metal profiles are
  read; their per-board members (`glbSHA256`, `batches`, `partOverrides`, `reviewedSurfaces`) are never used.
- `enrichment.mjs`, `cad-graphics-enrichment.mjs`, `appearance.mjs`, `final-appearance.mjs`, `surface-markings.mjs`,
  `surface-finishes.mjs`, `presentation-geometry.mjs`, `material-library.mjs` and `metal-materials.mjs` are kept as the
  reference orchestration and browser renderer. They import the ITC host layer (`catalog.mjs`, `pipeline.mjs`,
  `discovery.mjs`, `public-fetch.mjs`, `product-evidence.mjs`, `ecad-reader-pipeline.mjs`) or per-board registries,
  so Beyond the Circuit follows the same steps from TypeScript (server) and ports the Three.js finishing, the metal
  studio and the optical micro-grain of `metal-materials.mjs` to `packages/web/src/catalog/appearance/presentationLayers.ts`
  with an attribution header.

Shim: `shims/catalog-classify-materials.mjs` is generated by `vendor-itc.ps1`. It contains `classifyMaterials()`
copied verbatim from `board-library/catalog.mjs` (the script prints the excerpt SHA-256 and writes it into the file
header) plus two binding lines (`materialPolicy` from `material-policy.json`, `sourceVisualFinish` from
`source-visual-finish.mjs`). The rest of `catalog.mjs` reads per-board profiles and the ITC store at import time and is
not vendored.

Per-board data not vendored: `surface-markings.json`, `presentation-geometry.json`, `surface-finish-profile.json`,
`catalog-enrichment.json`, `profiles.json`, `board-education.json`, `nano-pcb-source.json`. Their absence means the
reused modules never resolve a finish, marking or coordinate by board checksum or name.
