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
$projectEnvs = New-Object System.Collections.Generic.List[string]
$mounts = New-Object System.Collections.Generic.List[string]
if (Get-Command $archonBin -ErrorAction SilentlyContinue) {
  try { $archonVersion = [string](& $archonBin version 2>$null | Select-Object -First 1) } catch { $archonVersion = '' }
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

$dockerArgs = @(
  'run', '--rm', '-i',
  '--network', 'none',
  '--read-only', '--tmpfs', '/tmp',
  '--security-opt', 'no-new-privileges',
  '--mount', 'type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock',
  '--mount', "type=bind,source=$skillDir,target=/skill,readonly",
  '--mount', "type=bind,source=$archonHome,target=/archon-home"
) + $mounts.ToArray() + @(
  '-e', 'ARCHON_PGSQL_ARCHON_VERSION', '-e', 'ARCHON_PGSQL_SHELL_DATABASE_URL',
  '-e', 'ARCHON_PGSQL_USER_DATABASE_URL', '-e', 'ARCHON_PGSQL_SHELL_BETTER_AUTH',
  '-e', 'ARCHON_PGSQL_USER_BETTER_AUTH', '-e', 'ARCHON_PGSQL_HOST_HOME', '-e', 'ARCHON_PGSQL_PROJECT_ENVS'
) + $passthrough.ToArray() + @(
  '-e', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH=0',
  '-w', '/skill',
  $BunImage, 'bun', '/skill/src/cli.ts'
) + $args

& docker @dockerArgs
exit $LASTEXITCODE
