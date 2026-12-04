# Copies the Inside the Circuit (ITC) board-library files used by the native ECAD route and by the visual
# post-processing stage into packages/server/vendor/inside-the-circuit/{board-library,cad-viewer}, byte for byte,
# and verifies every copy by SHA-256. The only generated file is shims/catalog-classify-materials.mjs (a verbatim
# excerpt of catalog.mjs, see NOTICE.md). VENDOR.json and NOTICE.md in the destination are maintained by hand.
#
# Usage (PowerShell 5.1, repository root):
#   powershell -NoProfile -ExecutionPolicy Bypass -File packages\server\scripts\vendor-itc.ps1
param(
  [string]$Source = "C:\Users\Usuario\Documents\Proyectos\inside-the-circuit-reference",
  [string]$Destination = "",
  [switch]$AllowCommitDrift
)
$ErrorActionPreference = "Stop"
if ($Destination -eq "") { $Destination = Join-Path (Split-Path -Parent $PSScriptRoot) "vendor\inside-the-circuit" }

$expectedCommit = "18c0dda52ce54ea7f2ba1950ca0b662f4d7b4a82"
$gitDir = Join-Path $Source ".git"
$head = (Get-Content -LiteralPath (Join-Path $gitDir "HEAD") -Raw).Trim()
if ($head -match "^ref:\s*(.+)$") {
  $ref = $Matches[1].Trim()
  $refFile = Join-Path $gitDir ($ref -replace "/", "\")
  if (Test-Path -LiteralPath $refFile) { $commit = (Get-Content -LiteralPath $refFile -Raw).Trim() }
  else {
    $packed = Get-Content -LiteralPath (Join-Path $gitDir "packed-refs") | Where-Object { $_ -match (" " + [regex]::Escape($ref) + "$") } | Select-Object -First 1
    if (-not $packed) { throw "Cannot resolve $ref in the ITC clone" }
    $commit = ($packed -split " ")[0]
  }
} else { $commit = $head }
if ($commit -ne $expectedCommit -and -not $AllowCommitDrift) {
  throw "ITC clone is at $commit but VENDOR.json/NOTICE.md pin $expectedCommit. Update both files, then rerun with -AllowCommitDrift."
}

$library = Join-Path $Source "experiments\board-library"
$target = Join-Path $Destination "board-library"

$files = @(
  # Requested entry points
  "ecad-reader-pipeline.mjs", "build-ecad-base.py", "extract-pcb-presentation.py", "ecad-substrate-artwork.py",
  "ecad-surface-artwork.py", "assemble-ecad.py", "local-ecad-components.py", "supplement-ecad-regions.py",
  "mechanical-dimensions.mjs", "physical-recovery.py", "technical-model.mjs", "kicad-data.py",
  # Transitive Python modules (loaded by import, importlib spec_from_file_location or subprocess by the entry points)
  "mechanical-dimensions.py", "register-ecad.py", "register-named-ecad.py", "ecad-geometry.py", "native-ecad-frame.py",
  "ecad_coordinates.py", "technical_paths.py", "package_index.py", "package_compatibility.py", "technical-geometry.py",
  "assemble-local-components.py", "native-package-supplement.py", "convert-step.py", "cad_face_diagnostics.py",
  # Policies loaded by those modules
  "reconstruction-presentation-policy.json", "physical-registration-policy.json", "technical-policy.json"
)
$directories = @("ecad-readers", "physical_recovery")

# Visual post-processing stage (official graphics, surface markings, frame verification, board surfaces, appearance).
# Per-board registries are deliberately NOT copied: surface-markings.json, presentation-geometry.json,
# surface-finish-profile.json, catalog-enrichment.json, profiles.json, board-education.json.
$visualFiles = @(
  # Requested entry points
  "enrichment.mjs", "cad-graphics-enrichment.mjs", "extract-graphics-source.py", "extract-surface-markings.py",
  "verify-graphics-frame.py", "prepare-board-surfaces.py", "surface-markings.mjs", "presentation-geometry.mjs",
  "appearance.mjs", "final-appearance.mjs", "source-visual-finish.mjs", "surface-finishes.mjs",
  "material-library.mjs", "material-library.json", "visual-profile.json", "material-policy.json",
  "native-ecad-appearance.py",
  # Transitive: enrichment-policy.json (read by both .mjs and prepare-board-surfaces.py), prepare-physical-details.py
  # (imported by prepare-board-surfaces.py), glb.mjs (hash/inspectGLB; node:crypto only)
  "enrichment-policy.json", "prepare-physical-details.py", "glb.mjs"
)
$files += $visualFiles
$viewerFiles = @("metal-materials.mjs", "metal-profile.json", "metal-polished-profile.json")

$copied = 0
function Copy-Verified([string]$from, [string]$to) {
  if (-not (Test-Path -LiteralPath $from -PathType Leaf)) { throw "Missing source file: $from" }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $to) | Out-Null
  Copy-Item -LiteralPath $from -Destination $to -Force
  $a = (Get-FileHash -LiteralPath $from -Algorithm SHA256).Hash
  $b = (Get-FileHash -LiteralPath $to -Algorithm SHA256).Hash
  if ($a -ne $b) { throw "Checksum mismatch after copying $from" }
  $script:copied++
}

foreach ($name in $files) { Copy-Verified (Join-Path $library $name) (Join-Path $target $name) }
foreach ($directory in $directories) {
  $root = Join-Path $library $directory
  if (-not (Test-Path -LiteralPath $root -PathType Container)) { throw "Missing source directory: $root" }
  Get-ChildItem -LiteralPath $root -Recurse -File | Where-Object { $_.FullName -notmatch "\\__pycache__\\" -and $_.Extension -ne ".pyc" } | ForEach-Object {
    $relative = $_.FullName.Substring($root.Length).TrimStart("\")
    Copy-Verified $_.FullName (Join-Path (Join-Path $target $directory) $relative)
  }
}
$viewerSource = Join-Path $Source "experiments\cad-viewer"
foreach ($name in $viewerFiles) { Copy-Verified (Join-Path $viewerSource $name) (Join-Path (Join-Path $Destination "cad-viewer") $name) }

# catalog.mjs cannot be vendored whole: at import time it reads per-board profiles and the catalogue store.
# The visual stage only needs classifyMaterials. Copy that function verbatim into a thin shim whose only added lines
# are the two bindings it closes over (materialPolicy, sourceVisualFinish). The excerpt hash is printed for VENDOR.json.
$catalogText = [System.IO.File]::ReadAllText((Join-Path $library "catalog.mjs"), [System.Text.Encoding]::UTF8)
$startMarker = "export function classifyMaterials("
$endMarker = "export function saveReview("
$start = $catalogText.IndexOf($startMarker)
$end = $catalogText.IndexOf($endMarker)
if ($start -lt 0 -or $end -le $start -or $catalogText.IndexOf($startMarker, $start + 1) -ge 0) { throw "classifyMaterials excerpt not found exactly once in catalog.mjs" }
$excerpt = $catalogText.Substring($start, $end - $start).TrimEnd()
$sha = [System.Security.Cryptography.SHA256]::Create()
$excerptHash = -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($excerpt)) | ForEach-Object { $_.ToString("x2") })
$shim = @(
  "// GENERATED by packages/server/scripts/vendor-itc.ps1. Do not edit.",
  "// Shim: verbatim classifyMaterials() from ITC experiments/board-library/catalog.mjs at commit $commit",
  "// (excerpt SHA-256 $excerptHash). MIT, Copyright (c) 2026 cafka and Inside the Circuit contributors; see ../LICENSE.",
  "// Only the two bindings below are added; catalog.mjs itself reads per-board data at import time and is not vendored.",
  "import fs from 'node:fs';",
  "import {sourceVisualFinish} from '../board-library/source-visual-finish.mjs';",
  "export const materialPolicy=JSON.parse(fs.readFileSync(new URL('../board-library/material-policy.json',import.meta.url)));",
  $excerpt,
  ""
) -join "`n"
$shimDir = Join-Path $Destination "shims"
New-Item -ItemType Directory -Force -Path $shimDir | Out-Null
[System.IO.File]::WriteAllText((Join-Path $shimDir "catalog-classify-materials.mjs"), $shim, (New-Object System.Text.UTF8Encoding $false))
Write-Host "classifyMaterials excerpt SHA-256: $excerptHash"

Copy-Verified (Join-Path $Source "LICENSE") (Join-Path $Destination "LICENSE")
Copy-Verified (Join-Path $Source "THIRD_PARTY_NOTICES.md") (Join-Path $Destination "THIRD_PARTY_NOTICES.md")

Write-Host "Vendored $copied files from ITC commit $commit into $Destination"
