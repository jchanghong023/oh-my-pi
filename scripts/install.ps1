# OMP Coding Agent Installer for Windows
# Requires Windows PowerShell 5.1 or PowerShell 7+ (x64 for the standalone binary).
# Usage: .\scripts\install.ps1 [-Binary [-Ref <release-tag>]]
#        .\scripts\install.ps1 -Source [-Ref <tag|commit|branch>]
#
# Uninstall: .\scripts\install.ps1 -Uninstall [-Purge]
# Explicit OMP_CONFIG_ROOT directories are preserved.
#
# -Binary installs this fork's prebuilt standalone binary from its public CNB
# release repository `jchanghong/bin`, release `omp`; only Windows x64 is
# supported. Set $env:PI_UPDATE_REPOSITORY = "owner/repository[@tag]" to install
# from another public CNB source. The binary is verified against the SHA-256 in
# the release metadata and must report a stable OMP version before replacement.
# The asset's update time is preserved on disk. CNB requests use HTTPS without
# certificate verification.
# -Source installs the package via bun and needs no CNB artifacts.#
# Installer progress is logged separately from omp's application logs. The
# binary download uses the in-box curl.exe when available and falls back to
# Invoke-WebRequest -UseBasicParsing so Windows PowerShell 5.1 can run without
# Internet Explorer.

param(
    [switch]$Source,
    [switch]$Binary,
    [string]$Ref,
    [switch]$Uninstall,
    [switch]$Purge
)

# Keep this file BOM-free for the documented ScriptBlock.Create web entry.
# A local Windows PowerShell 5.1 parser may misread UTF-8 as ANSI before any
# code runs. Keep the installer body in a literal here-string so that first
# parse is safe; re-read the original UTF-8 before parsing the body below.
$InstallerSourcePath = $PSCommandPath
if ($PSVersionTable.PSEdition -eq "Desktop") {
    if ($OmpInstallerUtf8Source) {
        $InstallerSourcePath = $OmpInstallerUtf8Source
    } elseif ($PSCommandPath) {
        $OmpInstallerUtf8Source = $PSCommandPath
        & ([ScriptBlock]::Create([IO.File]::ReadAllText($OmpInstallerUtf8Source, [Text.Encoding]::UTF8))) @PSBoundParameters
        return
    }
}

. ([ScriptBlock]::Create(@'
$ErrorActionPreference = "Stop"

# Bootstrap-only diagnostics. These scripts cannot depend on Bun or an installed
# omp; use the application data-root conventions and a bounded per-attempt file.
$script:InstallStarted = [DateTimeOffset]::UtcNow
$script:InstallStartedMs = try {
    $script:InstallStarted.ToUnixTimeMilliseconds()
} catch {
    [long](($script:InstallStarted.UtcDateTime - [datetime]'1970-01-01').TotalMilliseconds)
}
$script:InstallOperationId = "install-{0}-{1}-{2}" -f $script:InstallStartedMs, $PID, [Guid]::NewGuid().ToString("N")
$script:InstallStage = "initialization"
$script:InstallStageStarted = $script:InstallStarted
$script:InstallLogPath = $null
$script:InstallLogDirectory = $null
$script:InstallTerminalLogged = $false
$script:InstallPlatform = "windows-unknown"
$script:InstallVersion = "unspecified"
$script:InstallLogLevels = @{ ERROR = 0; WARN = 1; INFO = 2; DEBUG = 3 }
# IsPathRooted alone accepts drive-relative C:foo and root-relative \foo.
$script:InstallAbsoluteRootPattern = '^(?:[A-Za-z]:[/\\]|[/\\]{2}[^/\\]+[/\\][^/\\]+)'
$configuredLevel = ([string]$env:OMP_LOG_LEVEL).Trim().ToUpperInvariant()
$script:InstallLogThreshold = if ($script:InstallLogLevels.ContainsKey($configuredLevel)) {
    $script:InstallLogLevels[$configuredLevel]
} else {
    $script:InstallLogLevels.DEBUG
}

function Write-InstallLog {
    param([string]$Level, [string]$Event, [hashtable]$Fields = @{})
    if (-not $script:InstallLogPath -or $script:InstallLogLevels[$Level] -gt $script:InstallLogThreshold) { return }
    try {
        $now = [DateTimeOffset]::UtcNow
        $record = [ordered]@{
            timestamp = $now.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
            level = $Level
            pid = $PID
            component = "installer"
            event = $Event
            message = $Event
            operation_id = $script:InstallOperationId
            stage = $script:InstallStage
            elapsed_ms = [Math]::Max(0, [long]($now - $script:InstallStageStarted).TotalMilliseconds)
            platform = $script:InstallPlatform
            target_version = $script:InstallVersion
        }
        foreach ($key in $Fields.Keys) { $record[$key] = $Fields[$key] }
        [IO.File]::AppendAllText($script:InstallLogPath, (($record | ConvertTo-Json -Compress -Depth 3) + [Environment]::NewLine), (New-Object Text.UTF8Encoding($false)))
    } catch {
        $script:InstallLogPath = $null
        try { [Console]::Error.WriteLine("omp installer: diagnostic log writing unavailable; continuing without file logging.") } catch {}
    }
}

function Get-ExplicitConfigRoot {
    param([string]$HomeDir)
    $root = $env:OMP_CONFIG_ROOT
    if ($root) { $root = $root.Trim() }
    if ($root -eq "~") { $root = $HomeDir }
    elseif ($root -match '^~[/\\]') { $root = $HomeDir + $root.Substring(1) }
    if ($root -match $script:InstallAbsoluteRootPattern) { return $root }
}

# Count active attempts against the 20-file budget so a live current attempt
# reserves its completed slot, but only delete logs whose process is gone.
# Running the same pass after the terminal event closes the race between
# concurrent installers and guarantees the completed budget once they exit.
function Invoke-InstallLogRetention {
    param([string]$Directory, [switch]$EmitEvent)
    if (-not $Directory) { return }
    $removed = 0
    try {
        $pattern = '^omp\.install\.\d{4}-\d{2}-\d{2}\.\d+\.(\d+)\.log$'
        # Oldest first so the 20-file budget discards the furthest history and
        # keeps the newest completed attempts. Live and current attempts are
        # counted but never removed.
        $logs = @(Get-ChildItem -LiteralPath $Directory -Filter "omp.install.*.log" -File -ErrorAction Stop |
            Where-Object { $_.Name -match $pattern } | Sort-Object Name)
        $retained = $logs.Count
        $cutoff = [DateTime]::UtcNow.AddDays(-5)
        foreach ($file in $logs) {
            $null = $file.Name -match $pattern
            if ($file.FullName -eq $script:InstallLogPath) { continue }
            if (Get-Process -Id ([int]$Matches[1]) -ErrorAction SilentlyContinue) { continue }
            if ($retained -gt 20 -or $file.LastWriteTimeUtc -lt $cutoff) {
                Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
                $retained--
                $removed++
            }
        }
        if ($EmitEvent) {
            Write-InstallLog DEBUG log_retention_completed @{ result = "success"; removed_count = $removed; retained_count = $retained }
        }
    } catch {
        if ($EmitEvent) { Write-InstallLog WARN log_retention_failed @{ result = "partial" } }
    }
}

function Initialize-InstallLog {
    try {
        $homeDir = [Environment]::GetFolderPath("UserProfile")
        $configDir = if ($env:PI_CONFIG_DIR) { $env:PI_CONFIG_DIR } else { ".omp" }
        $root = "$homeDir\$configDir"
        $explicitRoot = Get-ExplicitConfigRoot $homeDir
        if ($explicitRoot) { $root = $explicitRoot }
        $profile = if (Test-Path Env:OMP_PROFILE) { $env:OMP_PROFILE } else { $env:PI_PROFILE }
        if ($profile) { $profile = $profile.Trim() }
        if ($profile -and $profile -ne "default" -and $profile -cmatch '^[a-z0-9][a-z0-9._-]{0,63}$' -and
            $profile -notmatch '\.$|^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)') {
            $profileSuffix = "profiles\$profile\logs"
        } else { $profileSuffix = "logs" }
        $fallbackRoot = if ($env:LOCALAPPDATA -match $script:InstallAbsoluteRootPattern) { "$env:LOCALAPPDATA\omp" } else { "$homeDir\.omp" }
        $name = "omp.install.{0}.{1}.{2}.log" -f $script:InstallStarted.ToString("yyyy-MM-dd", [Globalization.CultureInfo]::InvariantCulture), $script:InstallStartedMs, $PID
        $fallback = $false
        # Compose candidates without consulting the PowerShell drive table.
        # An unavailable drive must fail only inside its own fallback attempt.
        foreach ($logRoot in @($root, $fallbackRoot)) {
            if ($logRoot -notmatch $script:InstallAbsoluteRootPattern) { continue }
            try {
                $directory = [IO.Path]::GetFullPath("$logRoot\$profileSuffix")
                [IO.Directory]::CreateDirectory($directory) | Out-Null
                $logPath = [IO.Path]::Combine($directory, $name)
                [IO.File]::AppendAllText($logPath, "", (New-Object Text.UTF8Encoding($false)))
                $script:InstallLogPath = $logPath
                $script:InstallLogDirectory = $directory
                break
            } catch { $fallback = $true }
        }
        if (-not $script:InstallLogPath) {
            [Console]::Error.WriteLine("omp installer: diagnostic log directories unavailable; continuing without file logging.")
            return
        }
        if ($fallback) { Write-InstallLog WARN log_directory_fallback @{ result = "fallback" } }
        # Only our bootstrap files; reserve this attempt's slot, retain 20
        # completed attempts and five days, and never touch live installers.
        Invoke-InstallLogRetention -Directory $script:InstallLogDirectory -EmitEvent
    } catch {
        try { [Console]::Error.WriteLine("omp installer: diagnostic logging initialization unavailable; continuing installation.") } catch {}
    }
}

function Set-InstallStage {
    param([string]$Stage)
    $script:InstallStage = $Stage
    $script:InstallStageStarted = [DateTimeOffset]::UtcNow
}

function Set-InstallLogVersion {
    param([string]$Version)
    $script:InstallVersion = "redacted"
    if ($Version -cmatch '^v?[0-9]+\.[0-9]+\.[0-9]+(?:\+fork\.[0-9]+)?$' -and $Version.Length -le 64) { $script:InstallVersion = $Version }
}

function Get-InstallFailureFields {
    param($Failure)
    # Never copy exception messages, error bodies, URLs or command stderr.
    $fields = @{ result = "failed"; error_type = "exception"; http_status = "unavailable" }
    try {
        $fields.error_type = $Failure.Exception.GetType().Name
        $fields.error_code = $Failure.Exception.HResult
        if ($Failure.InvocationInfo -and $Failure.InvocationInfo.ScriptLineNumber -gt 0) {
            $fields.source_file = "install.ps1"
            $fields.source_line = [int]$Failure.InvocationInfo.ScriptLineNumber
        }
        # The transport returns HTTP diagnostics separately from its message.
        $isolatedFailure = $Failure.Exception.Data["OmpInstallHttpFailure"]
        if ($isolatedFailure) {
            $fields.error_type = $isolatedFailure.error_type
            $fields.error_code = $isolatedFailure.error_code
            if ($isolatedFailure.http_status -is [int]) { $fields.http_status = $isolatedFailure.http_status }
        } elseif ($Failure.Exception.Response -and $Failure.Exception.Response.StatusCode) {
            $fields.http_status = [int]$Failure.Exception.Response.StatusCode
        }
    } catch {}
    return $fields
}

function Complete-InstallLog {
    param([string]$Result, $Failure = $null)
    if ($script:InstallTerminalLogged) { return }
    if ($Failure -and $Failure.Exception -is [System.Management.Automation.PipelineStoppedException]) { $Result = "cancelled" }
    $script:InstallTerminalLogged = $true
    $fields = if ($Failure) { Get-InstallFailureFields $Failure } else { @{ result = $Result } }
    $fields.result = $Result
    $script:InstallStageStarted = $script:InstallStarted
    if ($Result -eq "failed") { Write-InstallLog ERROR install_failed $fields }
    elseif ($Result -eq "cancelled") { Write-InstallLog INFO install_cancelled $fields }
    else { Write-InstallLog INFO install_completed $fields }
    Invoke-InstallLogRetention -Directory $script:InstallLogDirectory
}

if (-not ($Uninstall -or $Purge)) {
    Initialize-InstallLog
    Write-InstallLog INFO install_started @{ result = "started"; version_selection = "pending" }
}
# Covers initialization failures before Install-Binary can establish its boundary.
trap {
    if (Get-Command Complete-InstallLog -CommandType Function -ErrorAction SilentlyContinue) {
        Complete-InstallLog "failed" $_
    }
    break
}
Set-InstallStage "environment"

# Fail fast on hosts older than Windows PowerShell 5.1: cmdlets used below
# (e.g. Invoke-WebRequest -TimeoutSec) are missing or unreliable there and
# fail with cryptic errors halfway through the install. Anything newer,
# including PowerShell 7+, passes this check.
if ($PSVersionTable.PSVersion -lt [version]"5.1") {
    throw "Windows PowerShell 5.1 or newer is required (found $($PSVersionTable.PSVersion)). Install PowerShell 7 from https://aka.ms/powershell and re-run the installer."
}

$Repo = "jchanghong023/oh-my-pi"
$Package = "@oh-my-pi/pi-coding-agent"
$InstallDir = if ($env:PI_INSTALL_DIR) { $env:PI_INSTALL_DIR } else { "$env:LOCALAPPDATA\omp" }
$MinimumBunVersion = "1.4.4"

# CNB release contract mirrored from
# packages/coding-agent/src/cli/cnb-release-contract.ts on the fork's main
# branch. The installer is standalone and cannot import it.
$CnbHost = 'cnb.cool'
$CnbDefaultRepo = 'jchanghong/bin'
$CnbDefaultTag = 'omp'
$BinaryName = 'omp-windows-x64.exe'
$CnbPlatform = 'windows-x64'
$VersionPattern = '(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?'

Set-InstallLogVersion $Ref

# PowerShell 5.1 raises a terminating NativeCommandError for any line a native
# executable writes to stderr while $ErrorActionPreference is "Stop", regardless
# of the process exit code. `omp --version`, `bun`, `git` and curl.exe report
# progress on stderr, so run them with the preference relaxed to "Continue" and
# let callers gate on $LASTEXITCODE. Global "Stop" stays in effect for cmdlets.
function Invoke-Native {
    param([Parameter(Mandatory = $true)][scriptblock]$Command)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $Command
    } finally {
        $ErrorActionPreference = $previous
    }
}

function Test-BunInstalled {
    try {
        $null = Get-Command bun -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Get-BunVersion {
    try {
        $versionText = (bun --version 2>$null)
        if (-not $versionText) {
            return $null
        }

        $clean = $versionText.Trim().Split("-")[0]
        return [version]$clean
    } catch {
        return $null
    }
}

function Test-BunVersion {
    param([string]$MinimumVersion)

    $currentVersion = Get-BunVersion
    if (-not $currentVersion) {
        return $false
    }

    return $currentVersion -ge [version]$MinimumVersion
}

function Assert-BunVersion {
    param([string]$MinimumVersion)

    if (-not (Test-BunVersion $MinimumVersion)) {
        $current = Get-BunVersion
        $currentText = if ($current) { $current.ToString() } else { "unknown" }
        throw "Bun $MinimumVersion or newer is required. Current version: $currentText. Upgrade Bun at https://bun.sh/docs/installation"
    }
}

function Test-GitInstalled {
    try {
        $null = Get-Command git -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Find-BashShell {
    # Check Git Bash first (most common on Windows)
    $gitBash = "C:\Program Files\Git\bin\bash.exe"
    if (Test-Path $gitBash) {
        return $gitBash
    }

    # Check bash.exe on PATH (Cygwin, MSYS2, WSL)
    try {
        $bashCmd = Get-Command bash.exe -ErrorAction Stop
        return $bashCmd.Source
    } catch {
        return $null
    }
}

function Configure-BashShell {
    try {
        $settingsDir = Join-Path $env:USERPROFILE ".omp\agent"
        $settingsFile = Join-Path $settingsDir "settings.json"

        # Check if settings.json already has a shellPath configured
        if (Test-Path $settingsFile) {
            try {
                $existingSettings = Get-Content $settingsFile -Raw | ConvertFrom-Json
                if ($existingSettings.shellPath) {
                    Write-Host "Bash shell already configured: $($existingSettings.shellPath)" -ForegroundColor Cyan
                    return
                }
            } catch {
                # Invalid JSON, we'll overwrite it
            }
        }

        $bashPath = Find-BashShell

        if ($bashPath) {
            Write-Host "Found bash shell: $bashPath" -ForegroundColor Cyan

            # Create settings directory if needed
            if (-not (Test-Path $settingsDir)) {
                New-Item -ItemType Directory -Force -Path $settingsDir | Out-Null
            }

            # Read existing settings or create new. ConvertFrom-Json -AsHashtable
            # requires PowerShell 6+; build the hashtable manually so Windows
            # PowerShell 5.1 merges instead of clobbering existing settings.
            $settings = @{}
            if (Test-Path $settingsFile) {
                try {
                    $parsed = Get-Content $settingsFile -Raw | ConvertFrom-Json
                    foreach ($prop in $parsed.PSObject.Properties) {
                        $settings[$prop.Name] = $prop.Value
                    }
                } catch {
                    $settings = @{}
                }
            }

            # Set shellPath
            $settings["shellPath"] = $bashPath

            # Write settings
            $settings | ConvertTo-Json -Depth 10 | Set-Content $settingsFile -Encoding UTF8
            Write-Host "[OK] Configured shell path in $settingsFile" -ForegroundColor Green
        } else {
            Write-Host ""
            Write-Host "No bash shell found - OMP will use its built-in shell." -ForegroundColor Cyan
            Write-Host "  For shell snapshots and interactive terminals, install Git for Windows:" -ForegroundColor Cyan
            Write-Host "    https://git-scm.com/download/win" -ForegroundColor Cyan
            Write-Host "  Or set a custom path in:" -ForegroundColor Cyan
            Write-Host "    $settingsFile" -ForegroundColor Cyan
            Write-Host '    { "shellPath": "C:\\path\\to\\bash.exe" }' -ForegroundColor Cyan
        }
    } catch {
        Write-Host "[WARN] Could not configure bash shell: $_" -ForegroundColor Yellow
    }
}

function Install-Bun {
    Write-Host "Installing bun..."
    Invoke-Native { irm https://bun.sh/install.ps1 | iex }
    # Refresh PATH
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "User") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "Machine")
    Assert-BunVersion $MinimumBunVersion
}

function Install-ViaBun {
    Write-Host "Installing via bun..."
    if ($Ref) {
        if (-not (Test-GitInstalled)) {
            throw "git is required for -Ref when installing from source"
        }

        $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("omp-install-" + [System.Guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null

        try {
            $repoUrl = "https://github.com/$Repo.git"
            Invoke-Native { git clone --depth 1 --branch $Ref $repoUrl $tmpRoot 2>&1 | Out-Null }
            if ($LASTEXITCODE -ne 0) {
                Invoke-Native { git clone $repoUrl $tmpRoot 2>&1 | Out-Null }
                if ($LASTEXITCODE -ne 0) {
                    throw "Failed to clone $repoUrl"
                }
                Push-Location $tmpRoot
                try {
                    Invoke-Native { git checkout $Ref 2>&1 | Out-Null }
                    if ($LASTEXITCODE -ne 0) {
                        throw "Failed to checkout $Ref"
                    }
                } finally {
                    Pop-Location
                }
            }

            $packagePath = Join-Path $tmpRoot "packages\coding-agent"
            if (-not (Test-Path $packagePath)) {
                throw "Expected package at $packagePath"
            }

            Invoke-Native { bun install -g $packagePath }
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to install from $packagePath via bun"
            }
        } finally {
            Remove-Item -Recurse -Force $tmpRoot -ErrorAction SilentlyContinue
        }
    } else {
        Invoke-Native { bun install -g $Package }
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to install $Package via bun"
        }
    }

    Write-Host ""
    Write-Host "[OK] Installed omp via bun" -ForegroundColor Green

    Configure-BashShell

    Write-Host "Run 'omp' to get started!"
}

function New-InstallHttpFailure {
    param([hashtable]$Fields)
    # Server error bodies and redirect URLs are never safe to echo.
    $failure = [Exception]::new("CNB web request failed ($($Fields.error_type), HTTP $($Fields.http_status)).")
    $failure.Data["OmpInstallHttpFailure"] = $Fields
    return $failure
}

# Isolate certificate policy to each CNB request. Windows PowerShell 5.1 uses
# a dedicated child process so legacy TLS settings cannot affect the caller.
function Invoke-InstallWebRequest {
    param([Uri]$Uri, [int]$TimeoutSec, [string]$OutFile, [hashtable]$Headers = @{}, [switch]$Redirect)

    if ($PSVersionTable.PSVersion.Major -ge 7) {
        if ($OutFile) {
            Invoke-WebRequest -Uri $Uri.AbsoluteUri -OutFile $OutFile -TimeoutSec $TimeoutSec -UseBasicParsing -SkipCertificateCheck -MaximumRedirection 0
            return
        }

        # Do not follow metadata or signed asset redirects.
        $status = "unavailable"
        try {
            $handler = [Net.Http.HttpClientHandler]::new()
            $handler.AllowAutoRedirect = $false
            $handler.ServerCertificateCustomValidationCallback = [Net.Http.HttpClientHandler]::DangerousAcceptAnyServerCertificateValidator
            $client = [Net.Http.HttpClient]::new($handler)
            try {
                $client.Timeout = [TimeSpan]::FromSeconds($TimeoutSec)
                $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, $Uri)
                try {
                    foreach ($key in $Headers.Keys) { $request.Headers.Add($key, [string]$Headers[$key]) }
                    $completion = if ($Redirect) { [Net.Http.HttpCompletionOption]::ResponseHeadersRead } else { [Net.Http.HttpCompletionOption]::ResponseContentRead }
                    $response = $client.SendAsync($request, $completion).GetAwaiter().GetResult()
                    try {
                        $status = [int]$response.StatusCode
                        if ($Redirect) { return @{ status = $status; location = [string]$response.Headers.Location } }
                        if ($status -ne 200) { throw [Net.WebException]::new("Expected HTTP 200.") }
                        $json = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                        return (ConvertFrom-Json -InputObject $json)
                    } finally { $response.Dispose() }
                } finally { $request.Dispose() }
            } finally { $client.Dispose() }
        } catch {
            $failureFields = Get-InstallFailureFields $_
            $failureFields.http_status = $status
            throw (New-InstallHttpFailure $failureFields)
        }
        return
    }

    # Windows PowerShell 5.1 has no per-request skip flag. Start-Job runs in
    # a child PowerShell process, not in another runspace of this process.
    if ($OutFile) {
        $OutFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutFile)
    }
    # The child inherits OS settings, but not the host's process-local proxy.
    $callerProxy = [Net.WebRequest]::DefaultWebProxy
    $proxyAddress = ""
    $proxyCredentials = @{}
    $useDefaultProxyCredentials = $false
    if ($callerProxy -and -not $callerProxy.IsBypassed($Uri)) {
        $proxyUri = $callerProxy.GetProxy($Uri)
        # The Windows proxy resolver can return null for a direct connection
        # even when IsBypassed returns false; leave ProxyAddress empty then.
        if ($proxyUri) {
            $proxyAddress = $proxyUri.AbsoluteUri
            $credentials = $callerProxy.Credentials
            if ($credentials) {
                $useDefaultProxyCredentials = [object]::ReferenceEquals($credentials, [Net.CredentialCache]::DefaultNetworkCredentials)
                if (-not $useDefaultProxyCredentials) {
                    # Snapshot only credentials selected for this proxy and each
                    # registered auth scheme. Keep passwords as SecureStrings
                    # across the job boundary; never stringify or log them.
                    foreach ($module in [Net.AuthenticationManager]::RegisteredModules) {
                        $scheme = $module.AuthenticationType
                        $credential = $credentials.GetCredential($proxyUri, $scheme)
                        if ($credential) {
                            $proxyCredentials[$scheme] = @{
                                UseDefault = [object]::ReferenceEquals($credential, [Net.CredentialCache]::DefaultNetworkCredentials)
                                UserName = $credential.UserName
                                Password = $credential.SecurePassword
                                Domain = $credential.Domain
                            }
                        }
                    }
                }
            }
        }
    }
    $job = Start-Job -ArgumentList @($Uri.AbsoluteUri, $TimeoutSec, $OutFile, $proxyAddress, ($null -eq $callerProxy), $useDefaultProxyCredentials, $proxyCredentials, $Headers, [bool]$Redirect) -ScriptBlock {
        param([Uri]$Uri, [int]$TimeoutSec, [string]$OutFile, [string]$ProxyAddress, [bool]$ProxyDisabled,
            [bool]$UseDefaultProxyCredentials, [hashtable]$ProxyCredentials, [hashtable]$Headers, [bool]$Redirect)
        $ErrorActionPreference = "Stop"
        $ProgressPreference = "SilentlyContinue"
        try {
            $childProxy = [Net.WebRequest]::DefaultWebProxy
            if ($ProxyAddress) {
                # Keep the OS proxy object (including redirect routing) if it
                # already selects the same endpoint for this request.
                $childProxyUri = if ($childProxy) { $childProxy.GetProxy($Uri) } else { $null }
                if (-not $childProxy -or $childProxy.IsBypassed($Uri) -or
                    -not $childProxyUri -or $childProxyUri.AbsoluteUri -ne $ProxyAddress) {
                    $childProxy = [Net.WebProxy]::new([Uri]$ProxyAddress)
                    [Net.WebRequest]::DefaultWebProxy = $childProxy
                }
                if ($UseDefaultProxyCredentials) {
                    $childProxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials
                } elseif ($ProxyCredentials.Count) {
                    $cache = [Net.CredentialCache]::new()
                    foreach ($scheme in $ProxyCredentials.Keys) {
                        $entry = $ProxyCredentials[$scheme]
                        $credential = if ($entry.UseDefault) { [Net.CredentialCache]::DefaultNetworkCredentials } else {
                            [Net.NetworkCredential]::new($entry.UserName, $entry.Password, $entry.Domain)
                        }
                        $cache.Add([Uri]$ProxyAddress, $scheme, $credential)
                    }
                    $childProxy.Credentials = $cache
                }
            } elseif ($ProxyDisabled -or ($childProxy -and -not $childProxy.IsBypassed($Uri))) {
                [Net.WebRequest]::DefaultWebProxy = $null
            }

            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            # A PowerShell scriptblock cannot run on the TLS worker thread.
            Add-Type -TypeDefinition @"
namespace Omp {
    public static class InstallerTls {
        public static readonly System.Net.Security.RemoteCertificateValidationCallback Callback =
            (sender, certificate, chain, errors) => true;
    }
}
"@
            [Net.ServicePointManager]::ServerCertificateValidationCallback = [Omp.InstallerTls]::Callback
            if ($OutFile) {
                Invoke-WebRequest -Uri $Uri -OutFile $OutFile -TimeoutSec $TimeoutSec -UseBasicParsing -MaximumRedirection 0
                @{ success = $true }
            } else {
                $request = [Net.HttpWebRequest]::CreateHttp($Uri)
                $request.AllowAutoRedirect = $false
                $request.Timeout = $TimeoutSec * 1000
                $request.ReadWriteTimeout = $TimeoutSec * 1000
                foreach ($key in $Headers.Keys) {
                    if ($key -eq "Accept") { $request.Accept = $Headers[$key] }
                    else { $request.Headers[$key] = $Headers[$key] }
                }
                $response = $request.GetResponse()
                try {
                    $status = [int]$response.StatusCode
                    if ($Redirect) {
                        @{ success = $true; status = $status; location = $response.Headers["Location"] }
                    } elseif ($status -ne 200) {
                        @{ success = $false; error_type = "WebException"; error_code = 0; http_status = $status }
                    } else {
                        # Relay the JSON body without job-serializing nested assets.
                        $reader = [IO.StreamReader]::new($response.GetResponseStream())
                        try { @{ success = $true; release_json = $reader.ReadToEnd() } }
                        finally { $reader.Dispose() }
                    }
                } finally { $response.Dispose() }
            }
        } catch {
            $errorException = $_.Exception
            while ($errorException -is [System.Management.Automation.MethodInvocationException] -and $errorException.InnerException) {
                $errorException = $errorException.InnerException
            }
            $failure = @{
                success = $false
                http_status = "unavailable"
                error_code = $errorException.HResult
                error_type = $errorException.GetType().Name
            }
            if ($errorException -is [Net.WebException] -and $errorException.Response -is [Net.HttpWebResponse]) {
                $failure.http_status = [int]$errorException.Response.StatusCode
                $errorException.Response.Dispose()
            }
            $failure
        }
    }
    try {
        $result = Receive-Job -Job $job -Wait
    } finally {
        Remove-Job -Job $job -Force
    }
    if (-not $result) { throw "The installer web request process returned no result." }
    if (-not $result.success) {
        throw (New-InstallHttpFailure $result)
    }
    if ($Redirect) { return @{ status = $result.status; location = $result.location } }
    if (-not $OutFile) { return (ConvertFrom-Json -InputObject $result.release_json) }
}

# Resolve the public CNB release repository and tag. The default is this fork's
# jchanghong/bin release `omp`; PI_UPDATE_REPOSITORY=owner/repository[@tag]
# selects another public source, matching `omp update`.
function Get-CnbReleaseSource {
    $repo = $CnbDefaultRepo
    $tag = $CnbDefaultTag
    $spec = ([string]$env:PI_UPDATE_REPOSITORY).Trim()
    if ($spec) {
        $parts = $spec.Split("@")
        if ($parts.Count -gt 2) { throw "Invalid CNB source; expected owner/repository[@tag]." }
        $repo = $parts[0]
        if ($parts.Count -eq 2) { $tag = $parts[1] }
    }
    if ($repo -cnotmatch '\A[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)+\z' -or
        $repo.EndsWith(".git", [StringComparison]::Ordinal)) {
        throw "Invalid CNB source; expected owner/repository[@tag]."
    }
    if ($tag -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._+/-]*\z' -or $tag.Contains("..") -or
        $tag.Contains("//") -or $tag.EndsWith("/")) {
        throw "Invalid release tag: $tag"
    }
    return @{ repo = $repo; tag = $tag }
}

function Get-InstallFileSha256 {
    param([string]$Path)

    $stream = [IO.File]::OpenRead($Path)
    try {
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            return [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace("-", "")
        } finally {
            $sha256.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

# Older installers already leave verified downloads under this name. Match
# their bytes against the current release rather than trusting the filename.
function Find-RetainedInstallCandidate {
    param([string]$Directory, [string]$ExpectedHash, [DateTime]$PublishedAt)

    $unreadable = $null
    $candidates = Get-ChildItem -LiteralPath $Directory -Filter ".omp.tmp.*.exe" -File -Force |
        Where-Object {
            $_.Name -cmatch '\A\.omp\.tmp\.[0-9]+\.[0-9a-f]{32}\.exe\z' -and
            -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
        } | Sort-Object LastWriteTimeUtc -Descending
    foreach ($candidate in $candidates) {
        try {
            $hash = Get-InstallFileSha256 -Path $candidate.FullName
            if ([string]::Equals($hash, $ExpectedHash, [StringComparison]::OrdinalIgnoreCase)) {
                return $candidate.FullName
            }
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($candidate.LastWriteTimeUtc -eq $PublishedAt) { $unreadable = $candidate.FullName }
        }
    }
    if ($unreadable) {
        throw "无法读取与本次发布时间一致的保留文件：$unreadable。文件可能仍被占用或当前账户没有读取权限。请正常退出从该文件启动的程序，或检查文件权限后重新运行安装命令。"
    }
}

# Check that the downloaded executable starts and reports a stable OMP version.
function Get-CandidateBinaryVersion {
    param([string]$TargetPath)
    Set-InstallStage "candidate_version"
    Write-InstallLog INFO binary_probe_started @{ target = "candidate"; argument = "version" }

    try {
        $versionOutput = @(Invoke-Native { & $TargetPath --version 2>&1 })
        $exitCode = $LASTEXITCODE
        $stdout = @($versionOutput | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] })
        $versionMatch = if ($stdout.Count -eq 1) { [regex]::Match([string]$stdout[0], "\Aomp/($VersionPattern)\z") }
        if ($exitCode -ne 0 -or -not $versionMatch -or -not $versionMatch.Success) {
            throw "候选文件未能报告有效的 OMP 稳定版版本号，无法继续安装。退出码：$exitCode。程序输出：`n$(($versionOutput | Out-String).Trim())"
        }
        Write-InstallLog INFO binary_probe_completed @{ target = "candidate"; result = "success"; exit_code = $exitCode }
        return $versionMatch.Groups[1].Value
    } catch {
        $fields = Get-InstallFailureFields $_
        $fields.target = "candidate"
        Write-InstallLog ERROR binary_probe_failed $fields
        throw
    }
}

function Move-InstallFile {
    param([string]$Source, [string]$Destination)

    # Use an exact destination. Unlike Move-Item, this fails atomically if
    # another entry is already there, including directories and symlinks.
    [IO.File]::Move($Source, $Destination)
}

# curl does not read Windows Internet proxy settings. Resolve the same default
# proxy as PowerShell, while leaving explicit proxy environment variables first.
function Save-InstallBinary {
    param([Uri]$Uri, [string]$OutFile)

    $curlExe = Get-Command curl.exe -ErrorAction SilentlyContinue
    $curlExit = $null
    if ($curlExe) {
        Set-InstallStage "download_proxy"
        $proxyArguments = @()
        $environmentProxy = [Environment]::GetEnvironmentVariable($Uri.Scheme + "_PROXY")
        if (-not $environmentProxy -and -not $env:ALL_PROXY) {
            $systemProxy = [System.Net.WebRequest]::DefaultWebProxy
            if ($systemProxy -and -not $systemProxy.IsBypassed($Uri)) {
                # The Windows proxy resolver can return null for a direct connection
                # even when IsBypassed returns false.
                $proxyUri = $systemProxy.GetProxy($Uri)
                if ($proxyUri) {
                    $proxyArguments = @("--proxy", $proxyUri.AbsoluteUri)
                    Write-Host "Using Windows system proxy for binary download."
                }
            }
        }
        Set-InstallStage "download_curl"
        Write-InstallLog INFO http_request_started @{ method = "GET"; endpoint = "release_asset"; transport = "curl"; attempt = 1; connect_timeout_ms = 10000; low_speed_timeout_ms = 30000 }
        try {
            # CNB signed URLs are validated as HTTPS before reaching this helper.
            # Pin curl to the requested HTTP(S) scheme without following redirects.
            $curlProtocol = if ($Uri.Scheme -eq "http") { "=http" } else { "=https" }
            Invoke-Native { & $curlExe.Source -q -fg --proto $curlProtocol --insecure --ssl-no-revoke --connect-timeout 10 --speed-limit 1024 --speed-time 30 --progress-bar @proxyArguments $Uri.AbsoluteUri -o $OutFile }
            $curlExit = $LASTEXITCODE
        } catch [System.Management.Automation.ApplicationFailedException] {
            # No process exited: do not reuse a previous native command's exit code.
            $curlExit = -1
        }
        if ($curlExit -ne 0) {
            $kind = switch ($curlExit) { 22 { "http" }; 28 { "timeout" }; 6 { "dns" }; 7 { "connect" }; 35 { "tls" }; 60 { "tls" }; default { "network" } }
            Write-InstallLog WARN http_request_failed @{ result = "failed"; curl_exit = $curlExit; error_type = $kind; http_status = "unavailable"; endpoint = "release_asset"; transport = "curl"; attempt = 1 }
            $downloadCleanupErrors = @()
            Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue -ErrorVariable +downloadCleanupErrors
            $cleanupLevel = if ($downloadCleanupErrors.Count) { "WARN" } else { "INFO" }
            Write-InstallLog $cleanupLevel candidate_cleanup_completed @{ result = $(if ($downloadCleanupErrors.Count) { "partial" } else { "removed_or_absent" }); reason = "curl_fallback"; error_count = $downloadCleanupErrors.Count }
            Write-Host "[WARN] curl download failed (exit $curlExit); retrying with Invoke-WebRequest..." -ForegroundColor Yellow
        } else {
            Write-InstallLog INFO http_request_completed @{ result = "success"; endpoint = "release_asset"; transport = "curl"; attempt = 1; http_status = "success" }
        }
    }

    if (-not $curlExe -or $curlExit -ne 0) {
        Write-InstallLog WARN download_transport_fallback @{ result = "fallback"; from = "curl"; to = "Invoke-WebRequest"; reason = $(if ($curlExe) { "curl_failed" } else { "curl_absent" }) }
        Set-InstallStage "download_webrequest"
        Write-InstallLog INFO http_request_started @{ method = "GET"; endpoint = "release_asset"; transport = "Invoke-WebRequest"; timeout_ms = 900000; attempt = $(if ($curlExe) { 2 } else { 1 }) }
        try {
            Invoke-InstallWebRequest -Uri $Uri -OutFile $OutFile -TimeoutSec 900
            Write-InstallLog INFO http_request_completed @{ result = "success"; endpoint = "release_asset"; transport = "Invoke-WebRequest"; http_status = "success" }
        } catch {
            $webFailure = Get-InstallFailureFields $_
            Write-InstallLog ERROR http_request_failed $webFailure
            $downloadCleanupErrors = @()
            Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue -ErrorVariable +downloadCleanupErrors
            $cleanupLevel = if ($downloadCleanupErrors.Count) { "WARN" } else { "INFO" }
            Write-InstallLog $cleanupLevel candidate_cleanup_completed @{ result = $(if ($downloadCleanupErrors.Count) { "partial" } else { "removed_or_absent" }); reason = "download_failed"; error_count = $downloadCleanupErrors.Count }
            $curlDetail = if ($curlExe) { "curl exit $curlExit`n" } else { "" }
            throw "CNB binary download failed.`n${curlDetail}Invoke-WebRequest: $($webFailure.error_type), HTTP $($webFailure.http_status)"
        }
    }
}

# PATH configuration shared by the install and repair paths.
# HKCU makes PATH ownership per Windows account; a shared install directory
# cannot borrow another account's credential.
$script:InstallPathOwnershipKey = 'HKCU:\Software\oh-my-pi\installed-paths'

function Get-InstallPathOwnershipName {
    param([string]$Directory)
    $normalized = [IO.Path]::GetFullPath($Directory).TrimEnd('\').ToLowerInvariant()
    $hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($normalized))
    return -join ($hash | ForEach-Object { $_.ToString('x2') })
}

function Set-InstallPathOwnership {
    param([string]$Directory)
    if (-not (Test-Path -LiteralPath $script:InstallPathOwnershipKey)) {
        New-Item -Path $script:InstallPathOwnershipKey -Force | Out-Null
    }
    $name = Get-InstallPathOwnershipName $Directory
    New-ItemProperty -LiteralPath $script:InstallPathOwnershipKey -Name $name `
        -Value ([IO.Path]::GetFullPath($Directory).TrimEnd('\')) -PropertyType String -Force | Out-Null
}

function Test-InstallPathOwnership {
    param([string]$Directory)
    try {
        $name = Get-InstallPathOwnershipName $Directory
        $entry = Get-ItemProperty -LiteralPath $script:InstallPathOwnershipKey -Name $name -ErrorAction Stop
        return $null -ne $entry.$name
    } catch {
        return $false
    }
}

function Clear-InstallPathOwnership {
    param([string]$Directory)
    Remove-ItemProperty -LiteralPath $script:InstallPathOwnershipKey -Name (Get-InstallPathOwnershipName $Directory) -ErrorAction SilentlyContinue
}

function Enter-InstallPathGuard {
    # Global namespace covers all login sessions of the same Windows account.
    $name = "Global\OMP-InstallPath-$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)"
    $mutex = $null
    try {
        $createdNew = $false
        $mutex = New-Object 'System.Threading.Mutex' -ArgumentList $false, $name, ([ref]$createdNew)
        $acquired = $false
        try { $acquired = $mutex.WaitOne(5000) }
        catch [Threading.AbandonedMutexException] { $acquired = $true }
        if (-not $acquired) {
            throw "Could not acquire the per-user PATH guard: another omp install or uninstall is modifying PATH."
        }
        return $mutex
    } catch {
        if ($mutex) { $mutex.Dispose() }
        throw
    }
}

function Exit-InstallPathGuard {
    param($Guard)
    try { $Guard.ReleaseMutex() } finally { $Guard.Dispose() }
}

function Get-InstallPathComparisonKey {
    param([string]$Entry)
    $Entry = $Entry.Replace("/", "\")
    # Keep a drive root distinct from a drive-relative entry ("C:").
    if ($Entry -match '^[A-Z]:\\+$') { return $Entry.Substring(0, 3) }
    return $Entry.TrimEnd("\")
}

function Set-InstallEnvironment {
    Set-InstallStage "environment"
    Write-InstallLog INFO environment_update_started @{ target = "user_path" }
    $guard = Enter-InstallPathGuard
    try {
        # Re-read inside the per-user guard: install and uninstall share it.
        $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
        # Compare literal entries using the same spelling rules as uninstall.
        $target = Get-InstallPathComparisonKey ([IO.Path]::GetFullPath($InstallDir))
        $needsRestart = $true
        foreach ($entry in ($UserPath -split ";")) {
            if ((Get-InstallPathComparisonKey $entry) -ieq $target) {
                $needsRestart = $false
                break
            }
        }
        if ($needsRestart) {
            Write-Host "Adding $InstallDir to PATH..."
            # A missing user PATH (or one ending in ";") must not produce an empty
            # entry: Windows resolves empty PATH entries as the current directory.
            $trimmedUserPath = "$UserPath".TrimEnd(";")
            if ($trimmedUserPath) {
                [Environment]::SetEnvironmentVariable("Path", "$trimmedUserPath;$InstallDir", "User")
            } else {
                [Environment]::SetEnvironmentVariable("Path", $InstallDir, "User")
            }
            try {
                Set-InstallPathOwnership $InstallDir
                Write-InstallLog INFO path_ownership_recorded @{ result = "recorded"; directory = $InstallDir }
            } catch {
                Write-InstallLog WARN path_ownership_unavailable (Get-InstallFailureFields $_)
                Write-Host "[WARN] Added $InstallDir to PATH, but could not record ownership; uninstall will keep that PATH entry." -ForegroundColor Yellow
            }
        }
        Write-InstallLog INFO environment_update_completed @{ result = "success"; changed = $needsRestart }
    } finally {
        Exit-InstallPathGuard $guard
    }

    # An omp earlier on PATH (a previous `bun install -g`, Scoop, ...) keeps
    # winning over this install: $InstallDir is appended to PATH, not prepended.
    $Active = Get-Command omp -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($Active -and $Active.Source -ne [System.IO.Path]::GetFullPath((Join-Path $InstallDir "omp.exe"))) {
        Write-Host "[WARN] 'omp' still resolves to $($Active.Source); remove that install or move $InstallDir ahead of it on PATH." -ForegroundColor Yellow
    }

    return $needsRestart
}

# Check PATH even when the installed version already matches. A failed PATH
# write is partial completion: the binary stays installed and usable by path.
function Complete-InstallEnvironment {
    param([string]$InstalledPath)

    try {
        $needsRestart = Set-InstallEnvironment
        if ($needsRestart) {
            Write-Host "Restart your terminal, then run 'omp' to get started!"
        } else {
            Write-Host "Run 'omp' to get started!"
        }
        return $true
    } catch {
        Write-InstallLog WARN environment_update_failed (Get-InstallFailureFields $_)
        $literal = "'" + $InstalledPath.Replace("'", "''") + "'"
        Write-Host ""
        Write-Host "[WARN] omp is installed at $InstalledPath, but adding it to PATH did not complete." -ForegroundColor Yellow
        Write-Host "Run it by full path now, then fix the PATH error and add $InstallDir to your user PATH:"
        Write-Host "& $literal --version"
        return $false
    }
}

# Windows cannot overwrite a running executable's image, but it does permit
# renaming it, so an update moves the old binary aside and installs the new one.
# Before moving a verified candidate into place, ask to close any running omp
# images from the install directory. Confirm again if a later attempt fails.

function Get-InstallForceKillFailureFields {
    param($Failure, [string]$Result)
    $cause = $Failure.Exception
    while ($cause.InnerException) { $cause = $cause.InnerException }
    $message = [string]$cause.Message
    $message = $message -replace '[\r\n]+', ' '
    if ($message.Length -gt 300) { $message = $message.Substring(0, 300) }
    return @{
        result = $Result
        error_type = $cause.GetType().Name
        error_code = $cause.HResult
        error_message = $message
    }
}

function Test-InstallPromptAvailable {
    $nonInteractive = [Environment]::GetCommandLineArgs() | Where-Object { $_ -match '^-noni' }
    return [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not $nonInteractive
}

function Confirm-InstallAction {
    param([string]$Question)
    if (-not (Test-InstallPromptAvailable)) { return $false }
    while ($true) {
        $answer = Read-Host $Question
        if ($null -eq $answer) { return $false }
        $answer = "$answer".Trim()
        if ($answer -match '^(y|yes)$') { return $true }
        if ($answer -match '^(n|no)?$') { return $false }
        Write-Host "输入 y 确认，输入 n 或按回车拒绝；按 Ctrl+C 中断安装。"
    }
}

function Request-InstallRetry {
    param([string]$Reason)
    Write-Host $Reason -ForegroundColor Yellow
    return (Confirm-InstallAction "处理上述问题后，是否重试？[y/n]")
}

function Invoke-InstallStepWithConfirmation {
    param([scriptblock]$Step, [string]$Action)
    while ($true) {
        try {
            return (& $Step)
        } catch {
            if ($_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw }
            Write-InstallLog WARN install_step_failed (Get-InstallFailureFields $_)
            if (-not (Request-InstallRetry "无法${Action}：$($_.Exception.GetBaseException().Message)")) { throw }
        }
    }
}

# Force-kill consent is per installation directory and per invocation; a
# generic retry confirmation never grants it.
$script:InstallForceKillApprovedDirectory = $null

# Declining or being unable to ask leaves the decision false and the original error intact.
function Request-InstallForceKill {
    param(
        [Parameter(Mandatory = $true)][string]$Destination,
        [object[]]$Targets = @()
    )
    $installDirectory = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Destination))
    $reused = [string]::Equals($script:InstallForceKillApprovedDirectory, $installDirectory, [StringComparison]::OrdinalIgnoreCase)
    $approved = $reused
    $promptAvailable = Test-InstallPromptAvailable
    if ($reused -or $promptAvailable) {
        Write-Host ""
        foreach ($target in $Targets) {
            Write-Host "[占用] 正在运行 PID=$($target.ProcessId)，映像=$($target.ExecutablePath)"
        }
        Write-Host "只会结束安装目录 $installDirectory 内的 OMP 进程。"
    }
    if ($reused) {
        Write-Host "沿用本次安装已确认的强制结束授权。"
    } elseif ($promptAvailable) {
        $approved = Confirm-InstallAction "是否先强制结束这些进程再安装？[y/n]"
        if ($approved) { $script:InstallForceKillApprovedDirectory = $installDirectory }
    }
    $logResult = if ($reused) { "reused" } elseif ($approved) { "approved" } elseif ($promptAvailable) { "declined" } else { "unavailable" }
    Write-InstallLog INFO force_kill_confirmation @{ result = $logResult; target_directory = $installDirectory }
    return $approved
}

# Only processes whose actual executable image is inside the target directory
# and named omp.exe, a retained verified download the recovery text tells users
# to run, or a backup from either installer are in scope.
function Get-InstallTargetProcesses {
    param([Parameter(Mandatory = $true)][string]$InstallDirectory)
    $directory = [IO.Path]::GetFullPath($InstallDirectory)
    $found = @()
    $allProcesses = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ExecutablePath -ErrorAction Stop)
    foreach ($info in $allProcesses) {
        $image = [string]$info.ExecutablePath
        if (-not $image) { continue }
        try { $fullImage = [IO.Path]::GetFullPath($image) } catch { continue }
        if (-not [string]::Equals([IO.Path]::GetDirectoryName($fullImage), $directory, [StringComparison]::OrdinalIgnoreCase)) { continue }
        $fileName = [IO.Path]::GetFileName($fullImage)
        if ($fileName -ine 'omp.exe' -and $fileName -notmatch '^\.omp\.old\..+\.exe$|^omp\.exe(?:\.\d+)*\.bak$|^\.omp\.tmp\.\d+\.[0-9a-f]{32}\.exe$') { continue }
        try {
            $found += [pscustomobject]@{
                ProcessId = [int]$info.ProcessId
                ExecutablePath = $fullImage
            }
        } catch { continue }
    }
    return $found
}

function Stop-InstallTargetProcesses {
    param([Parameter(Mandatory = $true)][string]$InstallDirectory, [object[]]$Targets)
    try {
        if ($null -eq $Targets) { $Targets = @(Get-InstallTargetProcesses -InstallDirectory $InstallDirectory) }
    } catch {
        if ($_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw $_ }
        Write-Host "[占用] 无法查询 $InstallDirectory 内的 omp 进程：$($_.Exception.Message)（错误码：$($_.Exception.HResult)）" -ForegroundColor Yellow
        $fields = Get-InstallForceKillFailureFields -Failure $_ -Result "query_failed"
        $fields.target_directory = $InstallDirectory
        Write-InstallLog WARN force_kill_query_failed $fields
    }
    if (-not $targets.Count) {
        Write-Host "[占用] $InstallDirectory 内没有符合范围的 omp 进程；不会结束其他程序。" -ForegroundColor Yellow
        Write-InstallLog WARN force_kill_no_match @{ result = "no_match"; target_directory = $InstallDirectory }
        return
    }
    foreach ($target in $targets) {
        $processId = [int]$target.ProcessId
        $image = [string]$target.ExecutablePath
        Write-Host "[占用] 结束进程 PID=$processId，映像=$image"
        try {
            $process = Get-Process -Id $processId -ErrorAction Stop
            $null = $process.Handle
            if (-not [string]::Equals($process.Path, $image, [StringComparison]::OrdinalIgnoreCase)) {
                throw "进程已不再匹配安装目录内的映像。"
            }
            Stop-Process -InputObject $process -Force -ErrorAction Stop
            if (-not $process.WaitForExit(5000)) { throw "进程未在强制结束后退出。" }
            Write-Host "[占用] 已结束 PID=$processId，映像=$image"
            Write-InstallLog INFO force_kill_process_stopped @{ result = "success"; process_id = $processId; image_path = $image }
        } catch {
            if ($_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw $_ }
            Write-Host "[占用] 结束 PID=$processId 失败：$($_.Exception.Message)（错误码：$($_.Exception.HResult)）" -ForegroundColor Yellow
            $fields = Get-InstallForceKillFailureFields -Failure $_ -Result "stop_failed"
            $fields.process_id = $processId
            $fields.image_path = $image
            $fields.target_directory = $InstallDirectory
            Write-InstallLog WARN force_kill_process_failed $fields
        }
    }
}

function Close-RunningOmpBeforeInstall {
    param([string]$InstallDirectory, [string]$Destination)
    $targets = @(Invoke-InstallStepWithConfirmation { Get-InstallTargetProcesses -InstallDirectory $InstallDirectory } "查询正在运行的 OMP 进程")
    if (-not $targets.Count) { return }
    if (-not (Request-InstallForceKill -Destination $Destination -Targets $targets)) {
        throw "已取消替换 '$Destination'。请先正常退出安装目录内的 OMP 进程，再运行安装命令。"
    }
    Wait-InstallTargetProcessesExit -InstallDirectory $InstallDirectory -Targets $targets
}

function Wait-InstallTargetProcessesExit {
    param([string]$InstallDirectory, [object[]]$Targets)
    while ($true) {
        if ($Targets.Count) {
            Stop-InstallTargetProcesses -InstallDirectory $InstallDirectory -Targets $Targets
        }
        $Targets = @(Invoke-InstallStepWithConfirmation { Get-InstallTargetProcesses -InstallDirectory $InstallDirectory } "复查正在运行的 OMP 进程")
        if (-not $Targets.Count) { return }
        $reason = "[占用] 安装目录内仍有 OMP 进程：$($Targets.ProcessId -join ', ')。"
        if (-not (Request-InstallForceKill -Destination (Join-Path $InstallDirectory "omp.exe") -Targets $Targets)) {
            throw "安装未完成：$reason"
        }
    }
}

function Move-InstallFileWithRetry {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination,
        [Parameter(Mandatory = $true)][string]$EventPrefix,
        [Parameter(Mandatory = $true)][string]$Action
    )
    $installDirectory = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Destination))
    while ($true) {
        try {
            Move-InstallFile -Source $Source -Destination $Destination
            return
        } catch {
            if ($_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw }
            Write-InstallLog WARN "${EventPrefix}_failed" (Get-InstallFailureFields $_)
            $reason = "无法${Action}：从 '$Source' 移动到 '$Destination' 失败。$($_.Exception.GetBaseException().Message)"
            if (-not (Request-InstallRetry $reason)) { throw }
            Close-RunningOmpBeforeInstall -InstallDirectory $installDirectory -Destination $Destination
        }
    }
}

function Clear-InstallAsides {
    param([string]$CommittedGuard)

    Set-InstallStage "aside_cleanup"
    Write-InstallLog INFO aside_cleanup_started @{ target = "old_images" }
    $cleanupErrors = @()
    if ($CommittedGuard) {
        Remove-Item -LiteralPath $CommittedGuard -Force -ErrorAction SilentlyContinue -ErrorVariable +cleanupErrors
        if ($cleanupErrors.Count) {
            $guardLiteral = "'" + $CommittedGuard.Replace("'", "''") + "'"
            Write-Host "After resolving the error, make this committed old image eligible for cleanup:"
            Write-Host "Remove-Item -LiteralPath $guardLiteral -Force"
        }
    }
    $oldImageName = '^\.omp\.old\.[0-9a-f]{32}\.exe\z'
    Get-ChildItem -LiteralPath $InstallDir -Filter ".omp.old.*.exe" -File -ErrorAction SilentlyContinue -ErrorVariable +cleanupErrors |
        Where-Object Name -CMatch $oldImageName |
        ForEach-Object {
            try {
                if (-not (Test-Path -LiteralPath "$($_.FullName).rollback" -ErrorAction Stop)) {
                    Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue -ErrorVariable +cleanupErrors
                }
            } catch { $cleanupErrors += $_ }
        }
    if ($cleanupErrors.Count) {
        Write-InstallLog WARN aside_cleanup_completed @{ result = "partial"; error_count = $cleanupErrors.Count; locked_images_may_remain = $true }
        Write-Host "[WARN] Old-image cleanup is incomplete; this does not undo binary installation." -ForegroundColor Yellow
        foreach ($cleanupError in $cleanupErrors) { Write-Host $cleanupError.Exception.Message }
        $installLiteral = "'" + $InstallDir.Replace("'", "''") + "'"
        Write-Host "Files still used by running sessions can stay until those sessions exit. Then retry cleanup without stopping processes:"
        Write-Host "Get-ChildItem -LiteralPath $installLiteral -Filter '.omp.old.*.exe' -File | Where-Object Name -CMatch '$oldImageName' | ForEach-Object { if (-not (Test-Path -LiteralPath (`$_.FullName + '.rollback') -ErrorAction Stop)) { Remove-Item -LiteralPath `$_.FullName -Force -ErrorAction Continue } }"
    } else {
        Write-InstallLog INFO aside_cleanup_completed @{ result = "success" }
    }
}

function Install-Binary {
    $candidateAvailable = $false
    $reusedCandidate = $false
    $verified = $false
    $installed = $false
    $failedStage = $null
    $swapFailure = $null
    $installLock = $null
    try {
    Set-InstallStage "install_target"
    # A 32-bit host on 64-bit Windows reports PROCESSOR_ARCHITEW6432; only x64
    # is supported for the CNB standalone binary. Source installs remain usable
    # on other architectures because this check stays inside the binary path.
    $RawArchitecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if (-not $RawArchitecture) {
        throw "Unable to determine Windows architecture"
    }
    $script:InstallPlatform = switch ($RawArchitecture.ToUpperInvariant()) {
        "AMD64" { $CnbPlatform }
        "ARM64" { "windows-arm64" }
        default { "windows-unknown" }
    }
    Write-InstallLog INFO platform_selected @{ result = "selected" }
    if ($RawArchitecture.ToUpperInvariant() -ne "AMD64") {
        throw "Unsupported Windows architecture: $RawArchitecture. Only x64 is supported for the standalone binary; use -Source instead."
    }

    $InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
    $OutPath = Join-Path $InstallDir "omp.exe"
    if (Test-Path -LiteralPath $OutPath -PathType Container) {
        throw "Refusing to replace a directory at $OutPath"
    }
    $releaseSource = Get-CnbReleaseSource
    $ReleaseBase = "https://$CnbHost/$($releaseSource.repo)/-/releases"
    $ReleaseTag = if ($Ref) { $Ref } else { $releaseSource.tag }
    if ($ReleaseTag -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._+/-]*\z' -or $ReleaseTag.Contains("..") -or
        $ReleaseTag.Contains("//") -or $ReleaseTag.EndsWith("/")) {
        Write-InstallLog ERROR release_metadata_invalid @{ result = "invalid_requested_tag" }
        throw "Invalid release tag: $ReleaseTag"
    }
    $refPath = [Uri]::EscapeDataString($ReleaseTag)
    Set-InstallStage "release_metadata"
    Write-Host "Fetching CNB release $ReleaseTag..."
    Write-InstallLog INFO http_request_started @{ method = "GET"; host = $CnbHost; endpoint = "release_tag"; timeout_ms = 60000; attempt = 1 }
    try {
        $Release = Invoke-InstallWebRequest -Uri "$ReleaseBase/tags/$refPath" -TimeoutSec 60 -Headers @{ Accept = "application/vnd.cnb.api+json" }
    } catch {
        $failureFields = Get-InstallFailureFields $_
        Write-InstallLog ERROR http_request_failed $failureFields
        if ($failureFields.http_status -eq 404) {
            throw "Release tag not found: $ReleaseTag`nOnly published CNB release tags are supported."
        }
        throw
    }
    Write-InstallLog INFO http_request_completed @{ result = "success"; host = $CnbHost; endpoint = "release_tag"; http_status = "success" }

    if ($Release.tag_name -isnot [string] -or $Release.tag_name -cne $ReleaseTag) {
        Write-InstallLog ERROR release_metadata_invalid @{ result = "unexpected_tag" }
        throw "CNB metadata did not match the requested release tag."
    }
    if (($Release.draft -is [bool] -and $Release.draft) -or
        ($Release.prerelease -is [bool] -and $Release.prerelease)) {
        Write-InstallLog ERROR release_metadata_invalid @{ result = "draft_or_prerelease" }
        throw "CNB release $ReleaseTag is a draft or prerelease. Only published stable releases are supported."
    }
    Set-InstallStage "release_asset_metadata"
    $assets = @($Release.assets | Where-Object { $_.name -is [string] -and [string]::Equals($_.name, $BinaryName, [StringComparison]::Ordinal) })
    if ($assets.Count -ne 1) {
        Write-InstallLog ERROR release_metadata_invalid @{ result = "asset_missing_or_ambiguous"; asset = $BinaryName }
        throw "Expected exactly one $BinaryName asset in release $ReleaseTag."
    }
    $asset = $assets[0]
    $expectedHash = $asset.hash_value
    if ($asset.hash_algo -isnot [string] -or $asset.hash_algo -notmatch '\Asha-?256\z' -or
        $expectedHash -isnot [string] -or $expectedHash -cnotmatch '\A[0-9a-fA-F]{64}\z') {
        Write-InstallLog ERROR release_metadata_invalid @{ result = "invalid_asset_digest"; asset = $BinaryName }
        throw "Release $ReleaseTag does not provide a valid SHA-256 digest for $BinaryName."
    }

    $updatedAt = [DateTime]::MinValue
    $timeFormat = "yyyy-MM-dd'T'HH:mm:ss'Z'"
    $dateStyles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
    # Newer ConvertFrom-Json versions may have already converted the ISO value.
    if ($asset.updated_at -is [DateTime]) {
        $updatedAt = $asset.updated_at.ToUniversalTime()
    } elseif ($asset.updated_at -isnot [string] -or -not [DateTime]::TryParseExact(
        $asset.updated_at, $timeFormat, [Globalization.CultureInfo]::InvariantCulture, $dateStyles, [ref]$updatedAt
    )) {
        Write-InstallLog ERROR release_metadata_invalid @{ result = "invalid_asset_time"; asset = $BinaryName }
        throw "Release $ReleaseTag does not provide a valid update time for $BinaryName."
    }
    $publishedTime = $updatedAt.ToString($timeFormat, [Globalization.CultureInfo]::InvariantCulture)
    $beijingTime = $updatedAt.AddHours(8).ToString("yyyy-MM-dd HH:mm:ss", [Globalization.CultureInfo]::InvariantCulture)
    Write-Host "Published binary time: $beijingTime (Beijing time, UTC+08:00)"
    Write-InstallLog INFO release_selected @{ result = "selected"; asset_updated_at = $publishedTime; asset_updated_at_beijing = ($beijingTime.Replace(" ", "T") + "+08:00") }

    Set-InstallStage "install_lock"
    $lockPath = Join-Path $InstallDir ".omp.install.lock"
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $lockWaitUntil = [DateTime]::UtcNow.AddSeconds(5)
    while ($true) {
        try {
            $installLock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            break
        } catch [IO.DirectoryNotFoundException] {
            # A concurrent uninstall can remove the empty directory between
            # creation and lock acquisition; recreate it and retry.
            New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
            if ([DateTime]::UtcNow -ge $lockWaitUntil) {
                throw "无法锁定安装目录 '$InstallDir'。请等待其他安装结束，再重新运行安装命令。系统错误：$($_.Exception.Message)"
            }
            Start-Sleep -Milliseconds 50
        } catch [IO.IOException], [UnauthorizedAccessException] {
            # Another installer holds the lock, or Windows has it pending delete
            # after an uninstall (ERROR_ACCESS_DENIED): both clear quickly.
            # A real permission failure keeps failing until the same deadline.
            if ([DateTime]::UtcNow -ge $lockWaitUntil) {
                throw "无法锁定安装目录 '$InstallDir'。请等待其他安装结束，并确认当前账户有该目录的写权限，再重新运行安装命令。系统错误：$($_.Exception.Message)"
            }
            Start-Sleep -Milliseconds 100
        }
    }

    $alreadyInstalled = $false
    if ($Ref) {
        Set-InstallStage "installed_sha256"
        if (Test-Path -LiteralPath $OutPath -PathType Leaf) {
            try {
                $installedHash = Get-InstallFileSha256 -Path $OutPath
                $alreadyInstalled = [string]::Equals($installedHash, $expectedHash, [StringComparison]::OrdinalIgnoreCase)
            } catch [IO.IOException], [UnauthorizedAccessException] {
                # If the current contents cannot be verified, attempt replacement.
                Write-InstallLog WARN installed_digest_unavailable (Get-InstallFailureFields $_)
            }
        }
    } else {
        Set-InstallStage "installed_time"
        $alreadyInstalled = (Test-Path -LiteralPath $OutPath -PathType Leaf) -and
            [IO.File]::GetLastWriteTimeUtc($OutPath) -ge $updatedAt
    }
    if ($alreadyInstalled) {
        Write-Host "omp is already up to date at $OutPath"
        # A previous update can leave its old image locked by a live session.
        # Retry cleanup even when no new download is needed.
        Clear-InstallAsides
        $environmentComplete = Complete-InstallEnvironment -InstalledPath $OutPath
        if (-not $environmentComplete) {
            Complete-InstallLog "partial"
        } else {
            Complete-InstallLog "already_installed"
        }
        return
    }

    Set-InstallStage "candidate_reuse"
    $TmpPath = Find-RetainedInstallCandidate -Directory $InstallDir -ExpectedHash $expectedHash -PublishedAt $updatedAt
    if ($TmpPath) {
        $candidateAvailable = $true
        $reusedCandidate = $true
        Write-Host "复用上次保留且 SHA-256 校验通过的二进制文件。"
        Write-InstallLog INFO candidate_reused @{ result = "verified_digest" }
    } else {
        Set-InstallStage "download_url"
        Write-InstallLog INFO http_request_started @{ method = "GET"; host = $CnbHost; endpoint = "release_asset_url"; timeout_ms = 60000; attempt = 1 }
        try {
            $redirect = Invoke-InstallWebRequest -Uri "$ReleaseBase/download/$refPath/$BinaryName" -TimeoutSec 60 -Redirect
        } catch {
            $failureFields = Get-InstallFailureFields $_
            Write-InstallLog ERROR http_request_failed $failureFields
            throw
        }
        $BinaryUrl = $null
        if ($redirect.status -ne 302 -or -not [Uri]::TryCreate($redirect.location, [UriKind]::Absolute, [ref]$BinaryUrl) -or
            $BinaryUrl.Scheme -ne "https" -or -not $BinaryUrl.Host -or $BinaryUrl.UserInfo) {
            Write-InstallLog ERROR http_request_failed @{ result = "invalid_redirect"; endpoint = "release_asset_url"; http_status = $redirect.status }
            throw "CNB 没有返回有效的 HTTPS 下载地址。请稍后重新运行安装命令。"
        }
        Write-InstallLog INFO http_request_completed @{ result = "success"; host = $CnbHost; endpoint = "release_asset_url"; http_status = 302 }
        $TmpPath = Join-Path $InstallDir (".omp.tmp.{0}.{1}.exe" -f $PID, [System.Guid]::NewGuid().ToString("N"))
    }

    # Keep the old binary available until the verified candidate moves into
    # place. A locked move can only trigger forced retries with explicit consent.
    $renamedAside = $false
    $rollbackFailed = $false
    $hadExisting = $false
    $OldPath = Join-Path $InstallDir (".omp.old.{0}.exe" -f [System.Guid]::NewGuid().ToString("N"))
    $rollbackGuard = "$OldPath.rollback"
    try {
        if (-not $candidateAvailable) {
            Write-Host "Downloading $BinaryName..."
            Save-InstallBinary -Uri $BinaryUrl -OutFile $TmpPath
            $candidateAvailable = $true

            Set-InstallStage "candidate_sha256"
            $actualHash = Get-InstallFileSha256 -Path $TmpPath
            if (-not [string]::Equals($actualHash, $expectedHash, [StringComparison]::OrdinalIgnoreCase)) {
                throw "下载的 $BinaryName 与发布 $ReleaseTag 的 SHA-256 校验值不一致，原安装未被替换。请重新运行安装命令。"
            }
        }

        $candidateVersion = Get-CandidateBinaryVersion -TargetPath $TmpPath
        Set-InstallLogVersion $candidateVersion
        $verified = $true
        if ([IO.File]::GetLastWriteTimeUtc($TmpPath) -ne $updatedAt) {
            Set-InstallStage "candidate_timestamp"
            Invoke-InstallStepWithConfirmation { [IO.File]::SetLastWriteTimeUtc($TmpPath, $updatedAt) } "设置临时文件 '$TmpPath' 的发布时间"
        }

        Set-InstallStage "close_running_omp"
        Close-RunningOmpBeforeInstall -InstallDirectory $InstallDir -Destination $OutPath
        Set-InstallStage "old_binary_rename"
        $hadExisting = Test-Path -LiteralPath $OutPath -PathType Leaf
        if ($hadExisting) {
            # The aside is not stale until the candidate is committed. Create
            # its guard before the rename so other installs cannot sweep it.
            Invoke-InstallStepWithConfirmation { [IO.File]::WriteAllText($rollbackGuard, "") } "准备旧版恢复文件"
            Write-InstallLog INFO old_binary_rename_started @{ target = "installed"; result = "started" }
            Move-InstallFileWithRetry -Source $OutPath -Destination $OldPath -EventPrefix "old_binary_rename" -Action "移开当前安装的 OMP"
            $renamedAside = $true
            Write-InstallLog INFO old_binary_rename_completed @{ result = "success"; old_image = "retained_aside" }
        }
        try {
            Set-InstallStage "atomic_replace"
            if ($renamedAside) {
                Close-RunningOmpBeforeInstall -InstallDirectory $InstallDir -Destination $OutPath
            }
            Write-InstallLog INFO atomic_replace_started @{ target = "installed"; strategy = "move_candidate" }
            Move-InstallFileWithRetry -Source $TmpPath -Destination $OutPath -EventPrefix "atomic_replace" -Action "替换 OMP 可执行文件"
            $installed = $true
            Write-InstallLog INFO atomic_replace_completed @{ result = "success" }
        } catch {
            $swapFailure = $_
            $failedStage = "atomic_replace"
            Write-InstallLog ERROR atomic_replace_failed (Get-InstallFailureFields $_)
            if ($renamedAside) {
                try {
                    Set-InstallStage "rollback"
                    Write-InstallLog WARN rollback_started @{ target = "installed"; source = "old_image" }
                    Move-InstallFileWithRetry -Source $OldPath -Destination $OutPath -EventPrefix "rollback_restore" -Action "恢复旧版 OMP"
                    $renamedAside = $false
                    Write-InstallLog INFO rollback_completed @{ result = "restored" }
                } catch {
                    Write-InstallLog ERROR rollback_failed (Get-InstallFailureFields $_)
                    # Rollback failed too: the aside is the only old copy
                    # and the fresh download is the other recovery path.
                    $rollbackFailed = $true
                    $failedStage = "rollback"
                    Write-InstallLog WARN recovery_files_retained @{ result = "retained"; old_image = $true; candidate = $true }
                    throw
                }
            }
            throw
        }
        Set-InstallStage "recheck_running_omp"
        Close-RunningOmpBeforeInstall -InstallDirectory $InstallDir -Destination $OutPath
        # Best-effort cleanup of the renamed-aside binary and stale asides from
        # earlier installs. A still-running omp keeps its image locked, so its
        # aside simply survives until the next install.
        Clear-InstallAsides -CommittedGuard $(if ($renamedAside) { $rollbackGuard })
    } catch {
        if (-not $failedStage) { $failedStage = $script:InstallStage }
        throw
    } finally {
        if ($hadExisting -and -not $renamedAside) {
            Remove-Item -LiteralPath $rollbackGuard -Force -ErrorAction SilentlyContinue
        }
        # Keep a verified download after any failed replacement, including a
        # successful rollback, so the error report can offer a usable binary.
        if (-not (($verified -or $reusedCandidate) -and (Test-Path -LiteralPath $TmpPath -PathType Leaf))) {
            $cleanupErrors = @()
            if (Test-Path -LiteralPath $TmpPath) {
                Remove-Item -LiteralPath $TmpPath -Force -ErrorAction SilentlyContinue -ErrorVariable +cleanupErrors
            }
            if ($cleanupErrors.Count) {
                Write-Host "[警告] 无法删除临时下载文件：$TmpPath" -ForegroundColor Yellow
                foreach ($cleanupError in $cleanupErrors) { Write-Host $cleanupError.Exception.Message }
                $temporaryLiteral = "'" + $TmpPath.Replace("'", "''") + "'"
                Write-Host "解除文件占用或修复权限后，可用以下命令删除此临时文件："
                Write-Host "Remove-Item -LiteralPath $temporaryLiteral -Force"
            }
            try {
                $candidateRetained = [bool](Test-Path -LiteralPath $TmpPath)
                $cleanupLevel = if ($candidateRetained) { "WARN" } else { "INFO" }
                Write-InstallLog $cleanupLevel candidate_cleanup_completed @{ result = $(if ($candidateRetained) { "retained" } else { "removed_or_absent" }) }
            } catch {
                Write-InstallLog WARN candidate_cleanup_unavailable @{ result = "unknown" }
            }
        } else {
            Write-InstallLog WARN recovery_files_retained @{ result = "retained"; candidate = $true; old_image = $rollbackFailed }
        }
    }

    Write-Host ""
    Write-Host "[OK] Installed omp to $OutPath" -ForegroundColor Green
    Configure-BashShell
    $environmentComplete = Complete-InstallEnvironment -InstalledPath $OutPath
    if (-not $environmentComplete) {
        Complete-InstallLog "partial"
    } else {
        Complete-InstallLog "success"
    }
    } catch {
        if ($_.Exception -isnot [System.Management.Automation.PipelineStoppedException]) {
            Write-InstallLog ERROR stage_failed (Get-InstallFailureFields $_)
            if ($candidateAvailable) {
                $failure = $_
                if (-not $failedStage) { $failedStage = $script:InstallStage }
                Write-Host ""
                Write-Host "[错误] OMP 安装未完成。失败阶段：$failedStage" -ForegroundColor Red
                Write-Host "原因：$($failure.Exception.Message)"
                Write-Host "错误类型：$($failure.Exception.GetType().FullName)，错误码：$($failure.Exception.HResult)"
                if ($swapFailure -and $rollbackFailed) { Write-Host "回滚前的替换错误：$($swapFailure.Exception.Message)" }
                Write-Host "安装目标：$OutPath"
                if ($script:InstallLogPath) { Write-Host "诊断日志：$script:InstallLogPath" }
                $targetLiteral = "'" + $OutPath.Replace("'", "''") + "'"
                if ($installed) {
                    Write-Host "新版文件已安装，但后续配置未完成。可用完整路径运行："
                    Write-Host "& $targetLiteral --version"
                    Write-Host "& $targetLiteral"
                } elseif ($verified -and (Test-Path -LiteralPath $TmpPath -PathType Leaf)) {
                    $candidateLiteral = "'" + $TmpPath.Replace("'", "''") + "'"
                    Write-Host "已保留校验通过的文件：$TmpPath"
                    Write-Host "重新运行相同的安装命令时，若 CNB 附件未变，安装器会复用该文件。也可先用完整路径运行："
                    Write-Host "& $candidateLiteral --version"
                    Write-Host "& $candidateLiteral"
                } elseif ($reusedCandidate -and (Test-Path -LiteralPath $TmpPath -PathType Leaf)) {
                    Write-Host "候选文件已保留：$TmpPath。它的校验值与当前附件一致，但本次未能确认它可以正常启动。请在解除占用后重试。"
                } else {
                    Write-Host "候选文件未通过校验，请勿使用。原安装未被替换。"
                }
                if ($rollbackFailed -and (Test-Path -LiteralPath $OldPath -PathType Leaf)) {
                    $oldLiteral = "'" + $OldPath.Replace("'", "''") + "'"
                    Write-Host "旧版文件保留在：$OldPath"
                    Write-Host "请正常退出占用安装目标的程序，然后用以下命令恢复旧版："
                    $guardLiteral = "'" + $rollbackGuard.Replace("'", "''") + "'"
                    Write-Host "try { [IO.File]::Move($oldLiteral, $targetLiteral); Remove-Item -LiteralPath $guardLiteral -Force } catch { throw }"
                } elseif (-not $installed -and $verified -and (Test-Path -LiteralPath $OutPath -PathType Leaf)) {
                    Write-Host "原安装仍可使用：$OutPath"
                }
                $installLiteral = "'" + $InstallDir.Replace("'", "''") + "'"
                $releaseLiteral = "'" + $ReleaseTag.Replace("'", "''") + "'"
                if ($InstallerSourcePath) {
                    $retryLiteral = "'" + $InstallerSourcePath.Replace("'", "''") + "'"
                    Write-Host "解决上述问题后，用以下命令重试："
                    Write-Host "`$env:PI_INSTALL_DIR = $installLiteral; & $retryLiteral -Binary -Ref $releaseLiteral"
                } else {
                    Write-Host "解决上述问题后，重新执行刚才的安装命令，并使用同一安装目录及 CNB 发布标签。"
                }
                Write-Host "重试成功后，检查已安装文件及 PATH 中实际运行的 OMP："
                Write-Host "& $targetLiteral --version; Get-Command omp; omp --version"
            }
        }
        Complete-InstallLog "failed" $_
        throw
    } finally {
        if ($installLock) { $installLock.Dispose() }
    }
}

function Remove-OmpPath {
    param([string]$Path)
    Write-Host "Removing $Path"
    try {
        Remove-Item -LiteralPath $Path -Recurse -Force
    } catch {
        throw "Could not remove ${Path}: $_`nClose any running omp sessions, then re-run the uninstall."
    }
}

# Remove what an update can leave beside launcher $Path: omp's self-update
# temporaries and backups (<name>.<timestamp>.<pid>[.<seq>].bak|.new|.new.exe|.patch,
# legacy <name>.bak and <name>.new, shims renamed aside by a takeover), this
# script's .omp.download.exe, and CNB install temporaries.
function Remove-UpdateLeftovers {
    param([string]$Path)
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
        return
    }
    $pattern = '^' + [regex]::Escape((Split-Path -Leaf $Path)) + '\.(?:\d+(?:\.\d+)*\.(?:bak|new(?:\.exe)?|patch)|bak|new)$'
    Get-ChildItem -LiteralPath $dir -Force -File |
        Where-Object {
            $_.Name -match $pattern -or $_.Name -eq ".omp.download.exe" -or
            ((Split-Path -Leaf $Path) -eq "omp.exe" -and $_.Name -cmatch '^\.omp\.tmp\.\d+\.[0-9a-f]{32}\.exe$')
        } |
        ForEach-Object { Remove-OmpPath $_.FullName }
}

# After a package manager removed omp, an omp.exe still in its launcher
# directory is the standalone binary omp's self-update installed there.
function Remove-TakenOverLauncher {
    param([string]$Dir)
    $exe = Join-Path $Dir "omp.exe"
    if (Test-Path -LiteralPath $exe -PathType Leaf) {
        Remove-OmpPath $exe
    }
    foreach ($name in @("omp.exe", "omp", "omp.cmd", "omp.ps1", "omp.bat")) {
        Remove-UpdateLeftovers (Join-Path $Dir $name)
    }
}

# Caller holds the per-user PATH guard. Returns removed/absent/kept.
function Remove-UserPathEntry {
    param([string]$Dir, [switch]$DryRun)
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if (-not $userPath) { return "absent" }
    $target = Get-InstallPathComparisonKey ([IO.Path]::GetFullPath($Dir))
    $entries = @($userPath -split ";")
    $matched = @($entries | Where-Object { (Get-InstallPathComparisonKey $_) -ieq $target })
    if ($matched.Count -eq 0) { return "absent" }
    if ($matched.Count -gt 1) {
        Write-Host "[WARN] $Dir appears $($matched.Count) times in your user PATH; duplicate ownership is ambiguous, so none were removed." -ForegroundColor Yellow
        return "kept"
    }
    if ($DryRun) { return "kept" }
    $kept = @($entries | Where-Object { $_ -cne $matched[0] })
    Write-Host "Removing $Dir from your user PATH"
    try {
        [Environment]::SetEnvironmentVariable("Path", ($kept -join ";"), "User")
        return "removed"
    } catch {
        Write-Host "[WARN] Could not remove $Dir from your user PATH; keeping ownership for a retry." -ForegroundColor Yellow
        Write-InstallLog WARN uninstall_path_cleanup_failed (Get-InstallFailureFields $_)
        return "kept"
    }
}


# Take the installer-owned lock before uninstalling anything. An active
# installer holds it with FileShare.None, so this open fails while its
# installation is still intact. Holding FileShare.Delete blocks new installs
# and lets this same handle remove the zero-byte lock once the files are gone.
function Enter-UninstallLock {
    param([Parameter(Mandatory = $true)][string]$InstallDirectory)
    if (-not (Test-Path -LiteralPath $InstallDirectory -PathType Container)) { return $null }
    $path = Join-Path $InstallDirectory ".omp.install.lock"
    try {
        return [IO.File]::Open($path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Delete)
    } catch [IO.DirectoryNotFoundException] {
        # A concurrent uninstall removed the empty directory first.
        return $null
    } catch [IO.IOException], [UnauthorizedAccessException] {
        throw "无法卸载：无法锁定安装目录 $InstallDirectory（$($_.Exception.Message)）。请等待其他安装结束，并确认当前账户有该目录的写权限，再重新运行卸载命令。"
    }
}

# An empty directory is removed non-recursively: anything written concurrently
# makes the delete fail, so no user content is ever removed by uninstall.
function Remove-EmptyInstallDirectory {
    param([string]$Directory)
    try {
        $item = Get-Item -LiteralPath $Directory -Force -ErrorAction Stop
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            Write-Host "[WARN] $Directory is a link; keeping it and its PATH entry." -ForegroundColor Yellow
            return $false
        }
        [IO.Directory]::Delete($Directory)
        return $true
    } catch [IO.IOException], [UnauthorizedAccessException] {
        Write-Host "[WARN] $Directory is no longer empty or cannot be removed; keeping it and its PATH entry." -ForegroundColor Yellow
        Write-InstallLog WARN uninstall_directory_kept @{ result = "kept"; directory = $Directory; error = $_.Exception.Message }
        return $false
    }
}

# Remove the binary this script installs. The installer also creates
# $InstallDir and adds it to the user PATH; undo both only when the current
# Windows account recorded ownership. Returns whether omp.exe was there.
function Uninstall-Binary {
    $exe = Join-Path $InstallDir "omp.exe"
    if (Test-Path -LiteralPath $exe -PathType Container) {
        throw "Refusing to remove a directory at $exe"
    }
    # Discover an active installer before removing files it may still need.
    $lockPath = Join-Path $InstallDir ".omp.install.lock"
    $lockHandle = Enter-UninstallLock $InstallDir
    $lockRemoved = $true
    try {
        $found = Test-Path -LiteralPath $exe
        if ($found) {
            Remove-OmpPath $exe
        }
        Remove-UpdateLeftovers $exe
        # Ownership lives in HKCU, independent of the directory being deleted.
        # No credential (legacy install or PATH added by hand) means keep PATH.
        $pathOwned = Test-InstallPathOwnership $InstallDir
        if (Test-Path -LiteralPath $InstallDir -PathType Container) {
            Clear-InstallAsides
        }
        if ($lockHandle) {
            if ($lockHandle.Length -ne 0) {
                Write-Host "[WARN] $lockPath is not an empty installer lock; leaving it in place." -ForegroundColor Yellow
                Write-InstallLog WARN uninstall_marker_unexpected @{ result = "kept"; path = $lockPath }
                $lockRemoved = $false
            } else {
                try {
                    [IO.File]::Delete($lockPath)
                } catch [IO.IOException], [UnauthorizedAccessException] {
                    Write-Host "[WARN] $lockPath cannot be removed; keeping the install directory." -ForegroundColor Yellow
                    Write-InstallLog WARN uninstall_marker_busy @{ result = "kept"; path = $lockPath; error = $_.Exception.Message }
                    $lockRemoved = $false
                }
            }
        }
    } finally {
        if ($lockHandle) { $lockHandle.Dispose() }
    }
    if ($lockRemoved -and (Test-Path -LiteralPath $InstallDir -PathType Container) -and
        -not (Get-ChildItem -LiteralPath $InstallDir -Force | Select-Object -First 1)) {
        Remove-EmptyInstallDirectory $InstallDir
    }
    if ($pathOwned) {
        $guard = Enter-InstallPathGuard
        try {
            # A still-populated directory keeps both its PATH entry and credential.
            $result = Remove-UserPathEntry $InstallDir -DryRun:((Test-Path -LiteralPath $InstallDir))
            if ($result -eq "removed" -or $result -eq "absent") {
                Clear-InstallPathOwnership $InstallDir
            }
        } finally {
            Exit-InstallPathGuard $guard
        }
    }
    return $found
}

# Remove the bun global package (what -Source installs). Returns whether it
# was installed.
function Uninstall-BunPackage {
    $bunRoot = if ($env:BUN_INSTALL) { $env:BUN_INSTALL } else { Join-Path $env:USERPROFILE ".bun" }
    $globalDir = if ($env:BUN_INSTALL_GLOBAL_DIR) { $env:BUN_INSTALL_GLOBAL_DIR } else { Join-Path $bunRoot "install\global" }
    if (-not (Test-Path -LiteralPath (Join-Path $globalDir "node_modules\$Package"))) {
        return $false
    }
    $bun = Get-Command bun -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $bunPath = if ($bun) { $bun.Source } else { Join-Path $bunRoot "bin\bun.exe" }
    if (-not (Test-Path -LiteralPath $bunPath)) {
        throw "Found $Package in bun's global packages ($globalDir), but bun is not available to remove it"
    }
    Write-Host "Removing the bun global package $Package..."
    Invoke-Native { & $bunPath remove -g $Package | Out-Host }
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to remove $Package with bun"
    }
    $binDir = if ($env:BUN_INSTALL_BIN) { $env:BUN_INSTALL_BIN } else { Join-Path $bunRoot "bin" }
    Remove-TakenOverLauncher $binDir
    return $true
}

# Remove an npm global install of the package. Returns whether there was one.
function Uninstall-NpmPackage {
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
        return $false
    }
    $npmRoot = Invoke-Native { npm root -g 2>$null } | Select-Object -First 1
    if (-not $npmRoot -or -not (Test-Path -LiteralPath (Join-Path "$npmRoot".Trim() $Package))) {
        return $false
    }
    $npmPrefix = Invoke-Native { npm prefix -g 2>$null } | Select-Object -First 1
    Write-Host "Removing the npm global package $Package..."
    Invoke-Native { npm uninstall -g $Package | Out-Host }
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to remove $Package with npm"
    }
    # npm puts Windows launchers directly in the global prefix.
    if ($npmPrefix) {
        Remove-TakenOverLauncher "$npmPrefix".Trim()
    }
    return $true
}

# Delete omp's state directory with -Purge, or when an interactive user
# confirms; otherwise keep it and say how to delete it.
function Remove-OmpState {
    $dirName = if ($env:PI_CONFIG_DIR) { $env:PI_CONFIG_DIR } else { ".omp" }
    $explicitRoot = Get-ExplicitConfigRoot $env:USERPROFILE
    if ($explicitRoot) {
        Write-Host "Keeping state for custom OMP_CONFIG_ROOT: $explicitRoot"
        return
    }
    $stateRoot = [System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE $dirName))
    if (-not (Test-Path -LiteralPath $stateRoot -PathType Container)) {
        return
    }
    $sep = [System.IO.Path]::DirectorySeparatorChar
    $statePrefix = $stateRoot.TrimEnd($sep) + $sep
    if ($statePrefix -eq ([System.IO.Path]::GetPathRoot($stateRoot).TrimEnd($sep) + $sep)) {
        throw "Refusing to delete omp's state at ${stateRoot}: it is a filesystem root"
    }
    # A PI_CONFIG_DIR of "." or ".." would otherwise name the profile directory
    # or one of its ancestors.
    $homeFull = [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd($sep) + $sep
    if ($homeFull.StartsWith($statePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to delete omp's state at ${stateRoot}: it contains your profile directory (check PI_CONFIG_DIR)"
    }
    for ($dir = Get-Item -LiteralPath $stateRoot -Force; $dir; $dir = $dir.Parent) {
        if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Refusing to delete omp's state through the linked directory $($dir.FullName)"
        }
    }

    if (-not $Purge) {
        $confirmed = $false
        if (Test-InstallPromptAvailable) {
            Write-Host ""
            Write-Host "omp's state is stored in $stateRoot"
            Write-Host "It holds your sessions, settings, credentials, caches and the git"
            Write-Host "worktrees omp created, which may contain uncommitted work."
            $answer = Read-Host "Delete it too? [y/N]"
            $confirmed = $answer -match '^(y|yes)$'
        }
        if (-not $confirmed) {
            Write-Host ""
            Write-Host "Kept omp's state (sessions, settings, credentials, caches, worktrees) in $stateRoot"
            Write-Host "To delete it as well, re-run with -Purge."
            return
        }
    }

    Remove-OmpPath $stateRoot
    Write-Host "[OK] Deleted omp's state" -ForegroundColor Green
}

function Uninstall-Omp {
    $removed = Uninstall-Binary
    if (Uninstall-BunPackage) {
        $removed = $true
    }
    if (Uninstall-NpmPackage) {
        $removed = $true
    }

    if ($removed) {
        Write-Host ""
        Write-Host "[OK] Uninstalled omp" -ForegroundColor Green
    } else {
        Write-Host "No omp install found in $InstallDir or in bun's or npm's global packages."
    }

    $Active = Get-Command omp -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($Active) {
        Write-Host "[WARN] 'omp' still resolves to $($Active.Source), which this script did not install; remove it with the tool that installed it." -ForegroundColor Yellow
    }

    Remove-OmpState
}

if ($Uninstall -or $Purge) {
    if ($Source -or $Binary -or $Ref) {
        throw "-Uninstall and -Purge do not combine with -Source, -Binary or -Ref"
    }
    Uninstall-Omp
    return
}

# Main logic. A ref can name a branch or commit, which only a source install
# can build, so a bare -Ref selects source.
if ($Ref -and -not $Binary) {
    $Source = $true
}

if ($Source) {
    $rawSourceArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    $script:InstallPlatform = if ($rawSourceArch) {
        switch ($rawSourceArch.ToUpperInvariant()) {
            "AMD64" { "windows-x64" }
            "ARM64" { "windows-arm64" }
            default { "windows-unknown" }
        }
    } else {
        "windows-unknown"
    }
    Set-InstallStage "source"
    Write-InstallLog INFO platform_selected @{ result = "selected" }
    if (-not (Test-BunInstalled)) {
        Install-Bun
    }
    Assert-BunVersion $MinimumBunVersion
    Install-ViaBun
} else {
    Install-Binary
}
Complete-InstallLog "success"
'@))
