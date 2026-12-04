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

# Enough for every run an installation holds; `archon workflow runs` lists 20 by default.
$RunLimit = '1000000'

# Archon lists workflow runs only from inside a git repository, even with --all. The skill runs
# Archon's read commands from this empty repository, which has no env file Archon could load.
function Get-ArchonCwd {
  $dir = Join-Path (Join-Path $archonHome 'archon-pgsql') 'archon-cwd'
  if (-not (Test-Path -LiteralPath (Join-Path $dir '.git'))) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $ErrorActionPreference = 'Continue'
    try { & git init -q $dir *> $null } catch { $null = $_ } finally { $ErrorActionPreference = 'Stop' }
  }
  return $dir
}

# Runs the installed Archon on the host with $runEnv set (a $null value unsets the variable), in
# $workDir, writing its stdout to $outFile as UTF-8 and appending its stderr to $logFile. Returns
# Archon's exit code.
function Invoke-HostArchon([hashtable]$runEnv, [string]$workDir, [string]$outFile, [string]$logFile, [string[]]$archonArgs) {
  if (-not (Get-Command $archonBin -ErrorAction SilentlyContinue)) {
    "Archon ($archonBin) is not on PATH." | Out-File -FilePath $logFile -Encoding utf8 -Append
    return 127
  }
  $saved = @{}
  foreach ($name in $runEnv.Keys) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, $runEnv[$name])
  }
  # Archon writes UTF-8 (doctor's check marks); decode it as such, whatever the console code page.
  $savedEncoding = [Console]::OutputEncoding
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
  Push-Location -LiteralPath $workDir
  $ErrorActionPreference = 'Continue'
  $code = 1
  try {
    $lines = @(& $archonBin @archonArgs 2>> $logFile)
    $code = $LASTEXITCODE
    [System.IO.File]::WriteAllText($outFile, (($lines | ForEach-Object { "$_" }) -join "`n"), (New-Object System.Text.UTF8Encoding $false))
  } catch {
    "$_" | Out-File -FilePath $logFile -Encoding utf8 -Append
    $code = 1
  } finally {
    $ErrorActionPreference = 'Stop'
    Pop-Location
    [Console]::OutputEncoding = $savedEncoding
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  }
  return $code
}

# True when Archon's server is gone: the pid in the Archon home's server.json no longer runs, and
# the server's port (from server.json, else Archon's default 3090) takes no connections.
function Test-ArchonStopped {
  $serverJson = Join-Path $archonHome 'server.json'
  $serverPid = 0
  $port = 3090
  if (Test-Path -LiteralPath $serverJson -PathType Leaf) {
    $server = $null
    try { $server = Get-Content -Raw -LiteralPath $serverJson | ConvertFrom-Json } catch { $server = $null }
    if ($server) {
      $value = 0
      if ([int]::TryParse([string]$server.pid, [ref]$value) -and $value -gt 0) { $serverPid = $value }
      if ([int]::TryParse([string]$server.port, [ref]$value) -and $value -ge 1 -and $value -le 65535) { $port = $value }
    }
  }
  $stopped = $true
  if ($serverPid -gt 0 -and (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine("refused: Process $serverPid, which $serverJson names as Archon's server, is still running. Stop Archon by the Restart plan first.")
    $stopped = $false
  }
  $client = New-Object System.Net.Sockets.TcpClient
  $open = $false
  try { $open = $client.ConnectAsync('127.0.0.1', $port).Wait(2000) } catch { $open = $false } finally { $client.Dispose() }
  if ($open) {
    [Console]::Error.WriteLine("refused: Port $port on 127.0.0.1, Archon's server port, still takes connections. Stop Archon by the Restart plan first.")
    $stopped = $false
  }
  return $stopped
}

if ($args.Count -gt 0 -and $args[0] -eq 'quiesce-check') {
  # Archon is still running: its own run list says whether any workflow run is running.
  if ($args.Count -gt 1) {
    [Console]::Error.WriteLine('archon-pgsql: quiesce-check takes no arguments.')
    exit 2
  }
  $runsCode = 127
  $runsJson = @()
  if (Get-Command $archonBin -ErrorAction SilentlyContinue) {
    $savedEncoding = [Console]::OutputEncoding
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
    $ErrorActionPreference = 'Continue'
    Push-Location -LiteralPath (Get-ArchonCwd)
    try {
      $runsJson = @(& $archonBin workflow runs --all --json --status running --limit $RunLimit 2>$null)
      $runsCode = $LASTEXITCODE
    } catch {
      $runsCode = 1
    } finally {
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = $savedEncoding
      Pop-Location
    }
  }
  $cliArgs = Get-CliArgs 'none' @('quiesce-check-run', [string]$runsCode)
  $runsJson | & docker @cliArgs
  exit $LASTEXITCODE
}

if ($args.Count -gt 0 -and ($args[0] -eq 'switch' -or $args[0] -eq 'revert' -or $args[0] -eq 'status')) {
  # These reach the database through the PostgreSQL container's network when it is running.
  # Revert and status work without it; switch then refuses.
  $network = $(if (Test-ContainerRunning) { "container:$container" } else { 'none' })
  $cliArgs = Get-CliArgs $network $args
  & docker @cliArgs
  exit $LASTEXITCODE
}

if ($args.Count -eq 0 -or ($args[0] -ne 'rehearse' -and $args[0] -ne 'migrate')) {
  $cliArgs = Get-CliArgs 'none' $args
  & docker @cliArgs
  exit $LASTEXITCODE
}

$command = $args[0]
if (-not (Test-ContainerRunning)) {
  [Console]::Error.WriteLine("refused: The skill's PostgreSQL container `"$container`" is not running. Run preflight first.")
  exit 1
}
$network = "container:$container"
$restArgs = @($args | Select-Object -Skip 1)
if ($command -eq 'migrate') {
  if (-not (Test-ArchonStopped)) { exit 1 }
  # The Migration runs in steps around the installed Archon: the CLI takes the Snapshot and
  # creates the Attempt's database, Archon builds its schema there, the CLI copies and checks the
  # rows, Archon reports its runs and health from both sides, and the CLI compares them.
  $cliArgs = Get-CliArgs $network (@('migrate-begin') + $restArgs)
} else {
  # The Rehearsal runs in three steps: the CLI takes the Snapshot and creates the throwaway
  # database, the installed Archon builds its own schema there, then the CLI copies the rows,
  # checks them and drops the database.
  $cliArgs = Get-CliArgs $network (@('rehearse-begin') + $restArgs)
}
$handoff = & docker @cliArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$parts = ([string]($handoff | Select-Object -Last 1)).Split("`t")
$attempt = $parts[0]
if ($parts.Count -ne 2 -or $attempt -notmatch '^(rehearsal|migration)-\d{8}T\d{9}Z$') {
  [Console]::Error.WriteLine("archon-pgsql: $command returned no attempt name.")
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
  [Console]::Error.WriteLine("Archon is building its schema in the $command database.")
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
$handoff = $null

if ($command -eq 'rehearse') {
  $parts = $null
  $cliArgs = Get-CliArgs $network @('rehearse-finish', $attempt, [string]$archonCode)
  & docker @cliArgs
  exit $LASTEXITCODE
}

$cliArgs = Get-CliArgs $network @('migrate-copy', $attempt, [string]$archonCode)
& docker @cliArgs
if ($LASTEXITCODE -ne 0) {
  $parts = $null
  exit 1
}
$checkDir = Join-Path $attemptDir 'archon-check'
$sqliteHome = Join-Path $checkDir 'sqlite-home'
$pgHome = Join-Path $checkDir 'postgresql-home'
$sqliteEnv = @{ ARCHON_HOME = $sqliteHome; DATABASE_URL = $null; ARCHON_TELEMETRY_DISABLED = '1' }
$pgEnv = @{ ARCHON_HOME = $pgHome; DATABASE_URL = $parts[1]; ARCHON_TELEMETRY_DISABLED = '1' }
$runsArgs = @('workflow', 'runs', '--all', '--json', '--limit', $RunLimit)
$archonCwd = Get-ArchonCwd
$codes = @(
  (Invoke-HostArchon $sqliteEnv $archonCwd (Join-Path $checkDir 'sqlite-runs.json') (Join-Path $sqliteHome 'archon.log') $runsArgs),
  (Invoke-HostArchon $sqliteEnv $archonCwd (Join-Path $checkDir 'sqlite-doctor.txt') (Join-Path $sqliteHome 'archon.log') @('doctor')),
  (Invoke-HostArchon $pgEnv $archonCwd (Join-Path $checkDir 'postgresql-runs.json') (Join-Path $pgHome 'archon.log') $runsArgs),
  (Invoke-HostArchon $pgEnv $archonCwd (Join-Path $checkDir 'postgresql-doctor.txt') (Join-Path $pgHome 'archon.log') @('doctor'))
)
$parts = $null
$pgEnv = $null
$cliArgs = Get-CliArgs $network (@('migrate-finish', $attempt) + @($codes | ForEach-Object { [string]$_ }))
& docker @cliArgs
exit $LASTEXITCODE
