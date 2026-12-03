# Installs the archon-pgsql skill for Claude Code, Codex and pi by linking skills\archon-pgsql into
# each of their skills folders that exists. It uses a directory junction, which needs no
# administrator rights or developer mode. Run it again after moving this checkout.
$ErrorActionPreference = 'Stop'

$sourceDir = Join-Path $PSScriptRoot 'skills\archon-pgsql'
$linked = 0

foreach ($skillsDir in @(
    (Join-Path $HOME '.claude\skills'),
    (Join-Path $HOME '.agents\skills'),
    (Join-Path $HOME '.pi\agent\skills'))) {
  if (-not (Test-Path -LiteralPath $skillsDir -PathType Container)) { continue }
  $target = Join-Path $skillsDir 'archon-pgsql'
  $existing = Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
  if ($existing) {
    if (-not ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      [Console]::Error.WriteLine("skipped: $target exists and is not a link; move it aside to install here")
      continue
    }
    if ([string]$existing.Target -eq $sourceDir) {
      Write-Output "already installed: $target"
      $linked++
      continue
    }
    # Deleting a junction without recursion removes the link only, never the folder it points to.
    $existing.Delete()
  }
  New-Item -ItemType Junction -Path $target -Target $sourceDir | Out-Null
  Write-Output "installed: $target -> $sourceDir"
  $linked++
}

if ($linked -eq 0) {
  [Console]::Error.WriteLine('No skills folder found. Create one of ~\.claude\skills, ~\.agents\skills or ~\.pi\agent\skills, or copy the folder by hand (see README.md).')
  exit 1
}
