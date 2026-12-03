# archon-pgsql entry point for Windows. It checks Docker, gathers the host facts the CLI cannot see
# from inside a container, then runs the skill's TypeScript CLI in a pinned Bun image.
# Works in Windows PowerShell 5.1 and PowerShell 7.
$ErrorActionPreference = 'Stop'

$BunImage = 'oven/bun:1.4.5-alpine'
$skillDir = Split-Path -Parent $PSScriptRoot

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine('refused: Docker is not installed. Install Docker Desktop, start it, and try again.')
  exit 1
}
& docker info *> $null
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine('refused: Docker is not running. Start Docker Desktop and try again.')
  exit 1
}

$archonHome = $env:ARCHON_HOME
if (-not $archonHome) { $archonHome = Join-Path $HOME '.archon' }
if ($archonHome -eq '~') { $archonHome = $HOME }
elseif ($archonHome.StartsWith('~/') -or $archonHome.StartsWith('~\')) { $archonHome = Join-Path $HOME $archonHome.Substring(2) }
if (-not (Test-Path -LiteralPath $archonHome -PathType Container)) {
  [Console]::Error.WriteLine("refused: The Archon home $archonHome does not exist. Install and run Archon first.")
  exit 1
}
$archonHome = (Resolve-Path -LiteralPath $archonHome).ProviderPath

# The state folder holds the database password: allow only the current user, without inherited
# entries. The CLI also sets mode 0600, which Windows bind mounts do not enforce.
$stateDir = Join-Path $archonHome 'archon-pgsql'
if (-not (Test-Path -LiteralPath $stateDir)) { New-Item -ItemType Directory -Path $stateDir | Out-Null }
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $stateDir /inheritance:r /grant:r "*${me}:(OI)(CI)F" *> $null
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("refused: Could not restrict access to $stateDir to the current user.")
  exit 1
}

$archonBin = $env:ARCHON_PGSQL_ARCHON_BIN
if (-not $archonBin) { $archonBin = 'archon' }
$archonVersion = ''
$archonCommit = ''
$projectEnvs = New-Object System.Collections.Generic.List[string]
$mounts = New-Object System.Collections.Generic.List[string]
if (Get-Command $archonBin -ErrorAction SilentlyContinue) {
  $versionLines = @()
  try { $versionLines = @(& $archonBin version 2>$null) } catch { $versionLines = @() }
  if ($versionLines.Count -gt 0) { $archonVersion = [string]$versionLines[0] }
  foreach ($line in $versionLines) {
    if ([string]$line -match '^\s*Git commit:\s*(\S+)') { $archonCommit = $Matches[1]; break }
  }
  $rows = @()
  try { $rows = @(& $archonBin project list 2>$null | Select-Object -Skip 1) } catch { $rows = @() }
  foreach ($row in $rows) {
    # `archon project list` prints one tab-separated row per project; PATH is column 5.
    $columns = ([string]$row).Split("`t")
    if ($columns.Count -lt 5 -or -not $columns[4]) { continue }
    $envFile = Join-Path (Join-Path $columns[4] '.archon') '.env'
    if (Test-Path -LiteralPath $envFile -PathType Leaf) {
      $mounts.Add('--mount')
      $mounts.Add("type=bind,source=$envFile,target=/host/projects/$($projectEnvs.Count).env,readonly")
      $projectEnvs.Add($envFile)
    }
  }
}

$userDatabaseUrl = [Environment]::GetEnvironmentVariable('DATABASE_URL', 'User')
$userBetterAuth = [Environment]::GetEnvironmentVariable('BETTER_AUTH_SECRET', 'User')

$env:ARCHON_PGSQL_ARCHON_VERSION = $archonVersion
$env:ARCHON_PGSQL_ARCHON_COMMIT = $archonCommit
$env:ARCHON_PGSQL_SHELL_DATABASE_URL = $env:DATABASE_URL
$env:ARCHON_PGSQL_USER_DATABASE_URL = $userDatabaseUrl
$env:ARCHON_PGSQL_SHELL_BETTER_AUTH = $(if ($env:BETTER_AUTH_SECRET) { '1' } else { '' })
$env:ARCHON_PGSQL_USER_BETTER_AUTH = $(if ($userBetterAuth) { '1' } else { '' })
$env:ARCHON_PGSQL_HOST_HOME = $archonHome
$env:ARCHON_PGSQL_PROJECT_ENVS = ($projectEnvs -join "`n")

$passthrough = New-Object System.Collections.Generic.List[string]
foreach ($name in 'ARCHON_PGSQL_CONTAINER', 'ARCHON_PGSQL_VOLUME') {
  if ([Environment]::GetEnvironmentVariable($name)) { $passthrough.Add('-e'); $passthrough.Add($name) }
}

# The docker arguments that run the skill's CLI. $network is none, or the PostgreSQL container's
# network for commands that talk to the database.
function Get-CliArgs([string]$network, [string[]]$cliArgs) {
  return @(
    'run', '--rm', '-i',
    '--network', $network,
    '--read-only', '--tmpfs', '/tmp',
    '--security-opt', 'no-new-privileges',
    '--mount', 'type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock',
    '--mount', "type=bind,source=$skillDir,target=/skill,readonly",
    '--mount', "type=bind,source=$archonHome,target=/archon-home"
  ) + $mounts.ToArray() + @(
    '-e', 'ARCHON_PGSQL_ARCHON_VERSION', '-e', 'ARCHON_PGSQL_ARCHON_COMMIT', '-e', 'ARCHON_PGSQL_SHELL_DATABASE_URL',
    '-e', 'ARCHON_PGSQL_USER_DATABASE_URL', '-e', 'ARCHON_PGSQL_SHELL_BETTER_AUTH',
    '-e', 'ARCHON_PGSQL_USER_BETTER_AUTH', '-e', 'ARCHON_PGSQL_HOST_HOME', '-e', 'ARCHON_PGSQL_PROJECT_ENVS'
  ) + $passthrough.ToArray() + @(
    '-e', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH=0',
    '-w', '/skill',
    $BunImage, 'bun', '/skill/src/cli.ts'
  ) + @($cliArgs | Where-Object { $null -ne $_ })
}

$container = $env:ARCHON_PGSQL_CONTAINER
if (-not $container) { $container = 'archon-postgres' }
function Test-ContainerRunning {
  $running = & docker inspect --format '{{.State.Running}}' $container 2>$null
  return ($LASTEXITCODE -eq 0 -and "$running".Trim() -eq 'true')
}

if ($args.Count -gt 0 -and ($args[0] -eq 'switch' -or $args[0] -eq 'revert')) {
  # These reach the database through the PostgreSQL container's network when it is running.
  # Revert works without it; switch then refuses.
  $network = $(if (Test-ContainerRunning) { "container:$container" } else { 'none' })
  $cliArgs = Get-CliArgs $network $args
  & docker @cliArgs
  exit $LASTEXITCODE
}

if ($args.Count -eq 0 -or $args[0] -ne 'rehearse') {
  $cliArgs = Get-CliArgs 'none' $args
  & docker @cliArgs
  exit $LASTEXITCODE
}

# The Rehearsal runs in three steps, because only the host can run Archon: the CLI takes the
# Snapshot and creates the throwaway database, the installed Archon builds its own schema there,
# then the CLI copies the rows, checks them and drops the database.
if (-not (Test-ContainerRunning)) {
  [Console]::Error.WriteLine("refused: The skill's PostgreSQL container `"$container`" is not running. Run preflight first.")
  exit 1
}
$network = "container:$container"
$restArgs = @($args | Select-Object -Skip 1)
$cliArgs = Get-CliArgs $network (@('rehearse-begin') + $restArgs)
$handoff = & docker @cliArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$parts = ([string]($handoff | Select-Object -Last 1)).Split("`t")
$attempt = $parts[0]
if ($parts.Count -ne 2 -or $attempt -notmatch '^rehearsal-\d{8}T\d{9}Z$') {
  [Console]::Error.WriteLine('archon-pgsql: rehearse-begin returned no attempt name.')
  exit 1
}

$attemptDir = Join-Path (Join-Path (Join-Path $archonHome 'archon-pgsql') 'attempts') $attempt
# A scratch Archon home and working folder, so that no env file Archon reads can replace the
# throwaway database's DATABASE_URL.
$schemaHome = Join-Path $attemptDir 'archon-home'
New-Item -ItemType Directory -Force -Path $schemaHome | Out-Null
$schemaLog = Join-Path $attemptDir 'archon-schema.log'
$archonCode = 0
if (Get-Command $archonBin -ErrorAction SilentlyContinue) {
  [Console]::Error.WriteLine('Archon is building its schema in the throwaway database.')
  $saved = @{}
  $runEnv = @{ ARCHON_HOME = $schemaHome; DATABASE_URL = $parts[1]; ARCHON_TELEMETRY_DISABLED = '1' }
  foreach ($name in $runEnv.Keys) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, $runEnv[$name])
  }
  Push-Location -LiteralPath $schemaHome
  $ErrorActionPreference = 'Continue'
  try {
    & $archonBin project list 2>&1 | ForEach-Object { "$_" } | Out-File -FilePath $schemaLog -Encoding utf8
    $archonCode = $LASTEXITCODE
  } catch {
    "$_" | Out-File -FilePath $schemaLog -Encoding utf8 -Append
    $archonCode = 1
  } finally {
    $ErrorActionPreference = 'Stop'
    Pop-Location
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  }
} else {
  "Archon ($archonBin) is not on PATH." | Out-File -FilePath $schemaLog -Encoding utf8
  $archonCode = 127
}
$parts = $null
$handoff = $null

$cliArgs = Get-CliArgs $network @('rehearse-finish', $attempt, [string]$archonCode)
& docker @cliArgs
exit $LASTEXITCODE
