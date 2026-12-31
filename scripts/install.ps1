# OMP Coding Agent Installer for Windows
# Requires Windows PowerShell 5.1 or PowerShell 7+ (x64 with x86-64-v3 for the standalone binary).
# Usage: .\scripts\install.ps1 [-Binary [-Ref <release-tag>]]
#        .\scripts\install.ps1 -Source [-Ref <tag|commit|branch>]
#
# Uninstall: .\scripts\install.ps1 -Uninstall [-Purge]
# Removes the standalone binary and any Bun and npm global installs of @oh-my-pi/pi-coding-agent.
# Explicit OMP_CONFIG_ROOT directories are preserved when set in this shell.
# -Purge deletes the entire selected state directory, including nested directories.
#
# -Binary installs this fork's prebuilt standalone binary from its public CNB
# release repository `jchanghong/bin`, release `omp`. Set
# $env:PI_UPDATE_REPOSITORY = "owner/repository[@tag]" to install
# from another public CNB source. The binary is verified against the SHA-256 in
# the release metadata and must report a stable OMP version before replacement.
# The asset's update time is preserved on disk. CNB requests use HTTPS without
# certificate verification.
# -Source -Ref builds the fork with Git, Bun, Rust, MSVC and Windows SDK.
# Without -Ref, -Source installs the upstream npm package via bun.
# The binary download uses the in-box curl.exe when available and falls back to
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

# Current phase, reported only in the terminal failure summary.
$script:InstallStage = "initialization"
function Set-InstallStage {
    param([string]$Stage)
    $script:InstallStage = $Stage
}

function Get-ExplicitConfigRoot {
    param([string]$HomeDir)
    $root = $env:OMP_CONFIG_ROOT
    # Protect paths wrapped in JavaScript trim() whitespace, including U+FEFF,
    # without narrowing the installer's existing whitespace protection.
    if ($root) { $root = $root -replace '\A[\s\uFEFF]+|[\s\uFEFF]+\z', '' }
    if ($root -eq "~") { $root = $HomeDir }
    elseif ($root -match '^~[/\\]') { $root = $HomeDir + $root.Substring(1) }
    # IsPathRooted alone accepts drive-relative C:foo and root-relative \foo.
    if ($root -match '^(?:[A-Za-z]:[/\\]|[/\\]{2}[^/\\]+[/\\][^/\\]+)') { return $root }
}

function Get-InstallFailureFields {
    param($Failure)
    # Never copy exception messages, error bodies, URLs or command stderr.
    $fields = @{ error_type = "exception"; http_status = "unavailable" }
    try {
        $fields.error_type = $Failure.Exception.GetType().Name
        # The transport returns HTTP diagnostics separately from its message.
        $isolatedFailure = $Failure.Exception.Data["OmpInstallHttpFailure"]
        if ($isolatedFailure) {
            $fields.error_type = $isolatedFailure.error_type
            if ($isolatedFailure.http_status -is [int]) { $fields.http_status = $isolatedFailure.http_status }
        } elseif ($Failure.Exception.Response -and $Failure.Exception.Response.StatusCode) {
            $fields.http_status = [int]$Failure.Exception.Response.StatusCode
        }
    } catch {}
    return $fields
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
$VersionPattern = '(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?'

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

        foreach ($tool in 'cargo', 'rustc') {
            if (-not (Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue)) {
                throw "$tool is required for -Source -Ref (Rust, MSVC C++ Build Tools and Windows SDK)."
            }
        }
        if ($Ref.StartsWith('-')) { throw "Invalid Git ref: $Ref" }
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
                Invoke-Native { git -C $tmpRoot checkout --detach $Ref -- }
                if ($LASTEXITCODE -ne 0) { throw "Failed to checkout $Ref" }
            }

            $manifest = Join-Path $tmpRoot "packages\coding-agent\package.json"
            $sourceVersion = ([IO.File]::ReadAllText($manifest) | ConvertFrom-Json).version
            if ($sourceVersion -isnot [string] -or $sourceVersion -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\z') {
                throw "Invalid packages/coding-agent/package.json version for $Ref"
            }
            Push-Location -LiteralPath $tmpRoot
            try {
                Invoke-Native { git submodule update --init --recursive }
                if ($LASTEXITCODE -ne 0) { throw "Failed to initialize submodules for $Ref" }
                Invoke-Native { bun install --frozen-lockfile }
                if ($LASTEXITCODE -ne 0) { throw "Failed to install workspace dependencies for $Ref" }
                Invoke-Native { bun --cwd=packages/natives run build }
                if ($LASTEXITCODE -ne 0) {
                    throw "Native build failed. Check the repository's Rust toolchain, Cargo, MSVC C++ Build Tools and Windows SDK."
                }
                Invoke-Native { bun --cwd=packages/coding-agent run build }
                if ($LASTEXITCODE -ne 0) { throw "Failed to build omp for $Ref" }
            } finally {
                Pop-Location
            }
            Install-Binary -SourceRoot $tmpRoot -SourceVersion $sourceVersion
            return
        } finally {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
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
                        @{ success = $false; error_type = "WebException"; http_status = $status }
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
    if (-not (Test-CnbRepository $repo)) { throw "Invalid CNB source; expected owner/repository[@tag]." }
    if (-not (Test-CnbReleaseTag $tag)) { throw "Invalid release tag: $tag" }
    return @{ repo = $repo; tag = $tag }
}

function Test-CnbRepository {
    param([string]$Repo)
    return $Repo -cmatch '\A[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)+\z' -and
        -not $Repo.EndsWith(".git", [StringComparison]::Ordinal)
}

function Test-CnbReleaseTag {
    param([string]$Tag)
    return $Tag -cmatch '\A[A-Za-z0-9][A-Za-z0-9._+/-]*\z' -and -not $Tag.Contains("..") -and
        -not $Tag.Contains("//") -and -not $Tag.EndsWith("/")
}

function Test-CnbReleaseIdentity {
    param([string]$Identity)
    if ($Identity -cnotmatch ('\Ahttps://' + [regex]::Escape($CnbHost) + '/(.+)/-/releases/tags/([^/]+)\z')) {
        return $false
    }
    $repo = $Matches[1]
    $encoded = $Matches[2]
    $tag = [Uri]::UnescapeDataString($encoded)
    return (Test-CnbRepository $repo) -and (Test-CnbReleaseTag $tag) -and
        [string]::Equals([Uri]::EscapeDataString($tag), $encoded, [StringComparison]::Ordinal)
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

function Test-InstalledBinaryCurrent {
    param([string]$Path, [string]$ReleaseIdentity, [string]$ExpectedHash, [DateTime]$PublishedAt, [switch]$Exact)

    Set-InstallStage "installed_time"
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    if (-not $Exact) {
        $installedAt = [IO.File]::GetLastWriteTimeUtc($Path)
        if ($installedAt -lt $PublishedAt) { return $false }
        # A missing stream cannot establish a change of source. Only -Ref
        # explicitly requests older bytes when provenance is unknown.
        $record = @(Get-Content -LiteralPath $Path -Stream OmpCnbRelease -TotalCount 2 -ErrorAction SilentlyContinue)
        if ($record.Count -eq 1 -and [string]::Equals($record[0], $ReleaseIdentity, [StringComparison]::Ordinal)) { return $true }
        if ($installedAt -gt $PublishedAt -and ($record.Count -ne 1 -or -not (Test-CnbReleaseIdentity $record[0]))) {
            Write-Host "Keeping newer $Path (unknown release source). To install the exact attachment, use -Binary -Ref <tag>."
            return $true
        }
    }
    Set-InstallStage "installed_sha256"
    try {
        $installedHash = Get-InstallFileSha256 -Path $Path
        return [string]::Equals($installedHash, $ExpectedHash, [StringComparison]::OrdinalIgnoreCase)
    } catch [IO.IOException], [UnauthorizedAccessException] {
        # If the current contents cannot be verified, attempt replacement.
        return $false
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
    param([string]$TargetPath, [string]$ExpectedVersion)
    Set-InstallStage "candidate_version"

    $versionOutput = @(Invoke-Native { & $TargetPath --version 2>&1 })
    $exitCode = $LASTEXITCODE
    $stdout = @($versionOutput | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] })
    if ($ExpectedVersion) {
        if ($exitCode -ne 0 -or $stdout.Count -ne 1 -or
            -not [string]::Equals([string]$stdout[0], "omp/$ExpectedVersion", [StringComparison]::Ordinal)) {
            throw "Expected omp/$ExpectedVersion from source build. Exit code: $exitCode. Output: $(($versionOutput | Out-String).Trim())"
        }
        return $ExpectedVersion
    }
    $versionMatch = if ($stdout.Count -eq 1) { [regex]::Match([string]$stdout[0], "\Aomp/($VersionPattern)\z") }
    if ($exitCode -ne 0 -or -not $versionMatch -or -not $versionMatch.Success) {
        throw "候选文件未能报告有效的 OMP 稳定版版本号，无法继续安装。退出码：$exitCode。程序输出：`n$(($versionOutput | Out-String).Trim())"
    }
    return $versionMatch.Groups[1].Value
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
            Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
            Write-Host "[WARN] curl download failed (exit $curlExit); retrying with Invoke-WebRequest..." -ForegroundColor Yellow
        }
    }

    if (-not $curlExe -or $curlExit -ne 0) {
        Set-InstallStage "download_webrequest"
        try {
            Invoke-InstallWebRequest -Uri $Uri -OutFile $OutFile -TimeoutSec 900
        } catch {
            $webFailure = Get-InstallFailureFields $_
            Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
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
            } catch {
                Write-Host "[WARN] Added $InstallDir to PATH, but could not record ownership; uninstall will keep that PATH entry." -ForegroundColor Yellow
            }
        }
    } finally {
        Exit-InstallPathGuard $guard
    }

    return $needsRestart
}

# Check PATH even when the installed version already matches. A failed PATH
# write is partial completion: the binary stays installed and usable by path.
function Complete-InstallEnvironment {
    param([string]$InstalledPath)

    try {
        $needsRestart = Set-InstallEnvironment
        # PATH is persisted for new terminals, not refreshed in the caller.
        # An earlier application (e.g. Scoop or bun) can also shadow this one.
        $active = Get-Command omp -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($active -and $active.Source -ne $InstalledPath) {
            Write-Host "[WARN] 'omp' still resolves to $($active.Source); remove that install or move $InstallDir ahead of it on PATH." -ForegroundColor Yellow
        }
        if ($needsRestart -or -not $active) {
            Write-Host "Restart your terminal, then run 'omp' to get started!"
        } else {
            Write-Host "Run 'omp' to get started!"
        }
        return $true
    } catch {
        $literal = "'" + $InstalledPath.Replace("'", "''") + "'"
        Write-Host ""
        Write-Host "[WARN] omp is installed at $InstalledPath, but configuring PATH did not complete." -ForegroundColor Yellow
        Write-Host "PATH error: $($_.Exception.GetBaseException().Message)"
        Write-Host "Run it by full path now, then fix the PATH error and add $InstallDir to your user PATH:"
        Write-Host "& $literal --version"
        return $false
    }
}

# Windows cannot overwrite a running executable's image, but it does permit
# renaming it, so an update moves the old binary aside and installs the new one.
# Before moving a verified candidate into place, ask to close any running omp
# images from the install directory. Confirm again if a later attempt fails.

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
    $reused = [string]::Equals($script:InstallForceKillApprovedDirectory, $installDirectory, [StringComparison]::Ordinal)
    $approved = $reused
    $promptAvailable = Test-InstallPromptAvailable
    Write-Host ""
    foreach ($target in $Targets) {
        Write-Host "[占用] 正在运行 PID=$($target.ProcessId)，映像=$($target.ExecutablePath)"
    }
    if ($reused -or $promptAvailable) {
        Write-Host "只会结束安装目录 $installDirectory 内的 OMP 进程。"
    }
    if ($reused) {
        Write-Host "沿用本次安装已确认的强制结束授权。"
    } elseif ($promptAvailable) {
        $approved = Confirm-InstallAction "是否先强制结束这些进程再安装？[y/n]"
        if ($approved) { $script:InstallForceKillApprovedDirectory = $installDirectory }
    }
    return $approved
}

# Resolve junctions and case aliases without conflating case-sensitive siblings.
function Get-InstallDirectoryFinalPath {
    param([string]$Directory)
    if (-not ("OmpInstallDirectory" -as [type])) {
        Add-Type -TypeDefinition @"
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class OmpInstallDirectory {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, System.IntPtr security,
        uint disposition, uint flags, System.IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);

    public static string FinalPath(string directory) {
        using (var handle = CreateFile(directory, 0, 7, System.IntPtr.Zero, 3, 0x02000000, System.IntPtr.Zero)) {
            if (handle.IsInvalid) throw new Win32Exception();
            var path = new StringBuilder(32768);
            uint size = GetFinalPathNameByHandle(handle, path, (uint)path.Capacity, 0);
            if (size == 0 || size >= path.Capacity) throw new Win32Exception();
            return path.ToString();
        }
    }
}
"@
    }
    return [OmpInstallDirectory]::FinalPath($Directory)
}

function Test-InstallProcessDirectory {
    param([string]$Directory, [string]$Image)
    $parent = [IO.Path]::GetDirectoryName($Image)
    if ([string]::Equals($parent, $Directory, [StringComparison]::Ordinal)) { return $true }
    try {
        $imageDirectory = Get-InstallDirectoryFinalPath $parent
    } catch [ComponentModel.Win32Exception] {
        # A process snapshot can refer to a directory that no longer exists.
        if ($_.Exception.GetBaseException().NativeErrorCode -in 2, 3) { return $false }
        throw
    }
    return [string]::Equals($imageDirectory, (Get-InstallDirectoryFinalPath $Directory), [StringComparison]::Ordinal)
}

# Match launchers (including the published asset name), retained candidates,
# and generated backup names in the target directory.
function Get-InstallTargetProcesses {
    param([Parameter(Mandatory = $true)][string]$InstallDirectory)
    $directory = [IO.Path]::GetFullPath($InstallDirectory)
    $found = @()
    $allProcesses = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ExecutablePath -ErrorAction Stop)
    foreach ($info in $allProcesses) {
        $image = [string]$info.ExecutablePath
        if (-not $image) { continue }
        try { $fullImage = [IO.Path]::GetFullPath($image) } catch { continue }
        $fileName = [IO.Path]::GetFileName($fullImage)
        if ($fileName -ine 'omp.exe' -and $fileName -ine $BinaryName -and
            $fileName -notmatch '^omp\.exe(?:\.\d+)*\.bak$|^\.omp\.(?:old|tmp\.\d+)\.[0-9a-f]{32}\.exe$') { continue }
        if (-not (Test-InstallProcessDirectory $directory $fullImage)) { continue }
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
    }
    if (-not $targets.Count) {
        Write-Host "[占用] $InstallDirectory 内没有符合范围的 omp 进程；不会结束其他程序。" -ForegroundColor Yellow
        return
    }
    foreach ($target in $targets) {
        $processId = [int]$target.ProcessId
        $image = [string]$target.ExecutablePath
        Write-Host "[占用] 结束进程 PID=$processId，映像=$image"
        try {
            $process = Get-Process -Id $processId -ErrorAction Stop
            $null = $process.Handle
            $currentImage = $process.Path
            if (-not [string]::Equals($currentImage, $image, [StringComparison]::OrdinalIgnoreCase) -or
                -not (Test-InstallProcessDirectory $InstallDirectory $currentImage)) {
                throw "进程已不再匹配安装目录内的映像。"
            }
            Stop-Process -InputObject $process -Force -ErrorAction Stop
            if (-not $process.WaitForExit(5000)) { throw "进程未在强制结束后退出。" }
            Write-Host "[占用] 已结束 PID=$processId，映像=$image"
        } catch {
            if ($_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw $_ }
            Write-Host "[占用] 结束 PID=$processId 失败：$($_.Exception.Message)（错误码：$($_.Exception.HResult)）" -ForegroundColor Yellow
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
    # Only a drop in the number of in-scope processes counts as progress: a
    # watchdog that restarts omp under a new PID leaves the count unchanged.
    $stallLimit = 3
    $stalled = 0
    $lowestCount = @($Targets).Count
    while ($true) {
        if ($Targets.Count) {
            Stop-InstallTargetProcesses -InstallDirectory $InstallDirectory -Targets $Targets
        }
        $Targets = @(Invoke-InstallStepWithConfirmation { Get-InstallTargetProcesses -InstallDirectory $InstallDirectory } "复查正在运行的 OMP 进程")
        if (-not $Targets.Count) { return }
        if ($Targets.Count -lt $lowestCount) {
            $lowestCount = $Targets.Count
            $stalled = 0
        } else {
            $stalled++
        }
        $reason = "[占用] 安装目录内仍有 OMP 进程：$($Targets.ProcessId -join ', ')。"
        if ($stalled -ge $stallLimit) {
            # Stop the automatic loop: force-kill is not making progress. The
            # failure summary names the directory and every remaining image;
            # the retry prompt is a generic one, never a new force-kill ask.
            Write-Host "[占用] 连续 $stalled 次强制结束后符合范围的进程数量没有减少，可能正在被守护进程重启或无法结束。" -ForegroundColor Yellow
            Write-Host "[占用] 目标目录：$InstallDirectory" -ForegroundColor Yellow
            foreach ($target in $Targets) {
                Write-Host "[占用] 仍在运行 PID=$($target.ProcessId)，映像=$($target.ExecutablePath)" -ForegroundColor Yellow
            }
            if (Confirm-InstallAction "手动处理占用后重试检查？[y/n]") {
                $stalled = 0
                $lowestCount = $Targets.Count
                continue
            }
            throw "安装未完成：强制结束没有进展；请按上方占用信息手动处理后重试。"
        }
        if (-not (Request-InstallForceKill -Destination (Join-Path $InstallDirectory "omp.exe") -Targets $Targets)) {
            throw "安装未完成：$reason"
        }
    }
}

# Restart Manager identifies file users, including non-OMP programs. It is
# diagnostic only; termination still uses the directory/image checks above.
function Write-InstallMoveBlockers {
    param([string]$Source, [string]$Destination)
    try {
        if (-not ("OmpInstallRestartManager" -as [type])) {
            Add-Type -TypeDefinition @"
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class OmpInstallRestartManager {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct ProcessInfo {
        public uint ProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME StartTime;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
        public string ApplicationName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string ServiceName;
        public uint ApplicationType, ApplicationStatus, SessionId;
        public int Restartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int RmStartSession(out uint session, int flags, StringBuilder key);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int RmRegisterResources(uint session, uint fileCount, string[] files,
        uint applicationCount, System.IntPtr applications, uint serviceCount, System.IntPtr services);
    [DllImport("rstrtmgr.dll", ExactSpelling = true)]
    private static extern int RmGetList(uint session, out uint needed, ref uint count,
        [Out] ProcessInfo[] processes, ref uint rebootReasons);
    [DllImport("rstrtmgr.dll", ExactSpelling = true)]
    private static extern int RmEndSession(uint session);

    public static ProcessInfo[] GetProcesses(string[] files) {
        uint session;
        int error = RmStartSession(out session, 0, new StringBuilder(33));
        if (error != 0) throw new Win32Exception(error);
        try {
            error = RmRegisterResources(session, (uint)files.Length, files, 0, System.IntPtr.Zero, 0, System.IntPtr.Zero);
            if (error != 0) throw new Win32Exception(error);
            ProcessInfo[] list = null;
            for (int attempt = 0; attempt < 4; attempt++) {
                uint needed, count = list == null ? 0 : (uint)list.Length, reasons = 0;
                error = RmGetList(session, out needed, ref count, list, ref reasons);
                if (error == 0) {
                    System.Array.Resize(ref list, (int)count);
                    return list;
                }
                if (error != 234) throw new Win32Exception(error); // ERROR_MORE_DATA
                list = new ProcessInfo[needed];
            }
            throw new Win32Exception(error);
        } finally {
            RmEndSession(session);
        }
    }
}
"@
        }
        $files = @($Source)
        if ([IO.File]::Exists($Destination)) { $files += $Destination }
        $blockers = [OmpInstallRestartManager]::GetProcesses($files)
        if (-not $blockers.Count) {
            Write-Host "[占用] Windows 未识别到占用这些文件的程序；请检查文件权限或解除占用后重试。" -ForegroundColor Yellow
        }
        foreach ($blocker in $blockers) {
            $name = if ($blocker.ApplicationName) { $blocker.ApplicationName } else { $blocker.ServiceName }
            Write-Host "[占用] 正在使用文件 PID=$($blocker.ProcessId)，程序=$name" -ForegroundColor Yellow
        }
    } catch {
        if ($_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw }
        Write-Host "[占用] 无法查询文件占用程序：$($_.Exception.GetBaseException().Message)" -ForegroundColor Yellow
    }
}

function Move-InstallFileWithRetry {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination,
        [Parameter(Mandatory = $true)][string]$Action,
        [switch]$Rollback
    )
    $installDirectory = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Destination))
    while ($true) {
        try {
            Move-InstallFile -Source $Source -Destination $Destination
            return
        } catch {
            if ($_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw }
            $errorDetail = $_.Exception.GetBaseException()
            Write-Host "无法${Action}：从 '$Source' 移动到 '$Destination' 失败。$($errorDetail.Message)" -ForegroundColor Yellow
            if (($errorDetail.HResult -band 0xffff) -in 5, 32, 33) {
                Write-InstallMoveBlockers -Source $Source -Destination $Destination
            }
            if (-not (Confirm-InstallAction "处理上述问题后，是否重试？[y/n]")) { throw }
            if (-not $Rollback) {
                Close-RunningOmpBeforeInstall -InstallDirectory $installDirectory -Destination $Destination
            }
        }
    }
}

function Clear-InstallAsides {
    param([string]$CommittedGuard, [switch]$ReportRecovery)

    Set-InstallStage "aside_cleanup"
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
                } elseif ($ReportRecovery) {
                    $_.FullName
                }
            } catch { $cleanupErrors += $_ }
        }
    if ($cleanupErrors.Count) {
        Write-Host "[WARN] Old-image cleanup is incomplete; this does not undo binary installation." -ForegroundColor Yellow
        foreach ($cleanupError in $cleanupErrors) { Write-Host $cleanupError.Exception.Message }
        $installLiteral = "'" + $InstallDir.Replace("'", "''") + "'"
        Write-Host "Files still used by running sessions can stay until those sessions exit. Then retry cleanup without stopping processes:"
        Write-Host "Get-ChildItem -LiteralPath $installLiteral -Filter '.omp.old.*.exe' -File | Where-Object Name -CMatch '$oldImageName' | ForEach-Object { if (-not (Test-Path -LiteralPath (`$_.FullName + '.rollback') -ErrorAction Stop)) { Remove-Item -LiteralPath `$_.FullName -Force -ErrorAction Continue } }"
    }
}

function Assert-SourceCandidate {
    param([string]$TargetPath, [string]$ExpectedVersion)
    $probe = Join-Path ([IO.Path]::GetTempPath()) ("omp-probe-" + [Guid]::NewGuid().ToString("N"))
    $oldConfig = $env:OMP_CONFIG_ROOT
    $oldNatives = $env:PI_NATIVES_DIR
    $oldOffline = $env:OMP_OFFLINE
    New-Item -ItemType Directory -Path $probe | Out-Null
    try {
        $env:OMP_CONFIG_ROOT = Join-Path $probe "config"
        $env:PI_NATIVES_DIR = Join-Path $probe "natives"
        $env:OMP_OFFLINE = "1"
        Push-Location -LiteralPath $probe
        try {
            $null = Get-CandidateBinaryVersion -TargetPath $TargetPath -ExpectedVersion $ExpectedVersion
            # --version alone does not load the embedded native module.
            Set-InstallStage "candidate_natives"
            [IO.File]::WriteAllText((Join-Path $probe "probe.txt"), "omp-native-probe-ok")
            $result = @(Invoke-Native { & $TargetPath grep omp-native-probe probe.txt --no-gitignore 2>&1 })
            if ($LASTEXITCODE -ne 0 -or -not ($result -cmatch 'omp-native-probe-ok')) {
                throw "Source build failed native grep check: $(($result | Out-String).Trim())"
            }
        } finally {
            Pop-Location
        }
    } finally {
        $env:OMP_CONFIG_ROOT = $oldConfig
        $env:PI_NATIVES_DIR = $oldNatives
        $env:OMP_OFFLINE = $oldOffline
        Remove-Item -LiteralPath $probe -Recurse -Force
    }
}

function Install-Binary {
    param([string]$SourceRoot, [string]$SourceVersion)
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
    if (-not $SourceRoot -and $RawArchitecture.ToUpperInvariant() -ne "AMD64") {
        throw "Unsupported Windows architecture: $RawArchitecture. Only x64 is supported for the standalone binary; use -Source instead."
    }

    $InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
    $OutPath = Join-Path $InstallDir "omp.exe"
    if (Test-Path -LiteralPath $OutPath -PathType Container) {
        throw "Refusing to replace a directory at $OutPath"
    }
    if ($SourceRoot) {
        $ReleaseTag = $Ref
        $builtPath = Join-Path $SourceRoot "packages\coding-agent\dist\omp.exe"
        if (-not (Test-Path -LiteralPath $builtPath -PathType Leaf)) {
            $builtPath = Join-Path $SourceRoot "packages\coding-agent\dist\omp"
        }
        $expectedSize = (Get-Item -LiteralPath $builtPath).Length
        $expectedHash = Get-InstallFileSha256 -Path $builtPath
    } else {
        $releaseSource = Get-CnbReleaseSource
        $ReleaseBase = "https://$CnbHost/$($releaseSource.repo)/-/releases"
        $ReleaseTag = if ($Ref) { $Ref } else { $releaseSource.tag }
        if (-not (Test-CnbReleaseTag $ReleaseTag)) { throw "Invalid release tag: $ReleaseTag" }
        $refPath = [Uri]::EscapeDataString($ReleaseTag)
        $releaseIdentity = "$ReleaseBase/tags/$refPath"
        Write-Host "The Windows standalone build requires x86-64-v3 (including AVX2). If your CPU or VM does not support it, cancel and use -Source instead."
        Set-InstallStage "release_metadata"
        Write-Host "Fetching CNB release $ReleaseTag..."
        try {
            $Release = Invoke-InstallWebRequest -Uri $releaseIdentity -TimeoutSec 60 -Headers @{ Accept = "application/vnd.cnb.api+json" }
        } catch {
            $failureFields = Get-InstallFailureFields $_
            if ($failureFields.http_status -eq 404) {
                throw "Release tag not found: $ReleaseTag`nOnly published CNB release tags are supported."
            }
            throw
        }

        if ($Release.tag_name -isnot [string] -or $Release.tag_name -cne $ReleaseTag) {
            throw "CNB metadata did not match the requested release tag."
        }
        if (($Release.draft -is [bool] -and $Release.draft) -or
            ($Release.prerelease -is [bool] -and $Release.prerelease)) {
            throw "CNB release $ReleaseTag is a draft or prerelease. Only published stable releases are supported."
        }
        Set-InstallStage "release_asset_metadata"
        $assets = @($Release.assets | Where-Object { $_.name -is [string] -and [string]::Equals($_.name, $BinaryName, [StringComparison]::Ordinal) })
        if ($assets.Count -ne 1) {
            throw "Expected exactly one $BinaryName asset in release $ReleaseTag."
        }
        $asset = $assets[0]
        $expectedSize = $asset.size
        if (($expectedSize -isnot [int] -and $expectedSize -isnot [long]) -or $expectedSize -le 0 -or $expectedSize -gt 9007199254740991L) {
            throw "Release $ReleaseTag does not provide a valid size for $BinaryName."
        }
        $expectedHash = $asset.hash_value
        if ($asset.hash_algo -isnot [string] -or $asset.hash_algo -notmatch '\Asha-?256\z' -or
            $expectedHash -isnot [string] -or $expectedHash -cnotmatch '\A[0-9a-fA-F]{64}\z') {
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
            throw "Release $ReleaseTag does not provide a valid update time for $BinaryName."
        }
        $beijingTime = $updatedAt.AddHours(8).ToString("yyyy-MM-dd HH:mm:ss", [Globalization.CultureInfo]::InvariantCulture)
        Write-Host "Published binary time: $beijingTime (Beijing time, UTC+08:00)"
    }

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

    if ($SourceRoot) {
        $TmpPath = Join-Path $InstallDir (".omp.tmp.{0}.{1}.exe" -f $PID, [System.Guid]::NewGuid().ToString("N"))
    } else {
        if (Test-InstalledBinaryCurrent -Path $OutPath -ReleaseIdentity $releaseIdentity -ExpectedHash $expectedHash -PublishedAt $updatedAt -Exact:([bool]$Ref)) {
            Write-Host "omp is already up to date at $OutPath"
            # A previous update can leave its old image locked by a live session.
            # Retry cleanup even when no new download is needed.
            Clear-InstallAsides
            Complete-InstallEnvironment -InstalledPath $OutPath | Out-Null
            return
        }

        Set-InstallStage "candidate_reuse"
        $TmpPath = Find-RetainedInstallCandidate -Directory $InstallDir -ExpectedHash $expectedHash -PublishedAt $updatedAt
        if ($TmpPath) {
            $candidateAvailable = $true
            $reusedCandidate = $true
            Write-Host "复用上次保留且 SHA-256 校验通过的二进制文件。"
        } else {
            Set-InstallStage "download_url"
            $redirect = Invoke-InstallWebRequest -Uri "$ReleaseBase/download/$refPath/$BinaryName" -TimeoutSec 60 -Redirect
            $BinaryUrl = $null
            if ($redirect.status -ne 302 -or -not [Uri]::TryCreate($redirect.location, [UriKind]::Absolute, [ref]$BinaryUrl) -or
                $BinaryUrl.Scheme -ne "https" -or -not $BinaryUrl.Host -or $BinaryUrl.UserInfo) {
                throw "CNB 没有返回有效的 HTTPS 下载地址。请稍后重新运行安装命令。"
            }
            $TmpPath = Join-Path $InstallDir (".omp.tmp.{0}.{1}.exe" -f $PID, [System.Guid]::NewGuid().ToString("N"))
        }
    }

    # Keep the old binary available until the verified candidate moves into
    # place. A locked move can only trigger forced retries with explicit consent.
    $renamedAside = $false
    $rollbackFailed = $false
    $hadExisting = $false
    $OldPath = Join-Path $InstallDir (".omp.old.{0}.exe" -f [System.Guid]::NewGuid().ToString("N"))
    $rollbackGuard = "$OldPath.rollback"
    try {
        if ($SourceRoot) {
            Set-InstallStage "stage_build"
            [IO.File]::Copy($builtPath, $TmpPath)
            Remove-Item -LiteralPath $SourceRoot -Recurse -Force
            $candidateAvailable = $true
        } elseif (-not $candidateAvailable) {
            Write-Host "Downloading $BinaryName..."
            Save-InstallBinary -Uri $BinaryUrl -OutFile $TmpPath
            $candidateAvailable = $true
        }
        Set-InstallStage "candidate_size"
        if ((Get-Item -LiteralPath $TmpPath -Force).Length -ne $expectedSize) {
            throw "下载的 $BinaryName 与发布 $ReleaseTag 的文件大小不一致，原安装未被替换。请重新运行安装命令。"
        }
        if (-not $reusedCandidate) {
            Set-InstallStage "candidate_sha256"
            $actualHash = Get-InstallFileSha256 -Path $TmpPath
            if (-not [string]::Equals($actualHash, $expectedHash, [StringComparison]::OrdinalIgnoreCase)) {
                throw "下载的 $BinaryName 与发布 $ReleaseTag 的 SHA-256 校验值不一致，原安装未被替换。请重新运行安装命令。"
            }
        }

        if ($SourceRoot) {
            Assert-SourceCandidate -TargetPath $TmpPath -ExpectedVersion $SourceVersion
        } else {
            $null = Get-CandidateBinaryVersion -TargetPath $TmpPath
        }
        $verified = $true
        if (-not $SourceRoot) {
            try {
                Set-Content -LiteralPath $TmpPath -Stream OmpCnbRelease -Value $releaseIdentity -Encoding Ascii -ErrorAction Stop
            } catch {
                if ($_.Exception -is [System.Management.Automation.PipelineStoppedException]) { throw }
                Write-Host "[WARN] Could not record the release on $TmpPath; use -Binary -Ref <tag> to request an older attachment." -ForegroundColor Yellow
            }
            if ([IO.File]::GetLastWriteTimeUtc($TmpPath) -ne $updatedAt) {
                Set-InstallStage "candidate_timestamp"
                Invoke-InstallStepWithConfirmation { [IO.File]::SetLastWriteTimeUtc($TmpPath, $updatedAt) } "设置临时文件 '$TmpPath' 的发布时间"
            }
        }
        Set-InstallStage "close_running_omp"
        Close-RunningOmpBeforeInstall -InstallDirectory $InstallDir -Destination $OutPath
        Set-InstallStage "old_binary_rename"
        $hadExisting = Test-Path -LiteralPath $OutPath -PathType Leaf
        if ($hadExisting) {
            # The aside is not stale until the candidate is committed. Create
            # its guard before the rename so other installs cannot sweep it.
            Invoke-InstallStepWithConfirmation { [IO.File]::WriteAllText($rollbackGuard, "") } "准备旧版恢复文件"
            Move-InstallFileWithRetry -Source $OutPath -Destination $OldPath -Action "移开当前安装的 OMP"
            $renamedAside = $true
        }
        try {
            Set-InstallStage "atomic_replace"
            if ($renamedAside) {
                Close-RunningOmpBeforeInstall -InstallDirectory $InstallDir -Destination $OutPath
            }
            Move-InstallFileWithRetry -Source $TmpPath -Destination $OutPath -Action "替换 OMP 可执行文件"
            $installed = $true
            Set-InstallStage "recheck_running_omp"
            Close-RunningOmpBeforeInstall -InstallDirectory $InstallDir -Destination $OutPath
        } catch {
            $swapFailure = $_
            $failedStage = $script:InstallStage
            try {
                Set-InstallStage "rollback"
                if ($installed) {
                    Move-InstallFileWithRetry -Source $OutPath -Destination $TmpPath -Action "收回尚未完成安装的新版 OMP" -Rollback
                    $installed = $false
                }
                if ($renamedAside) {
                    Move-InstallFileWithRetry -Source $OldPath -Destination $OutPath -Action "恢复旧版 OMP" -Rollback
                    $renamedAside = $false
                }
            } catch {
                # Keep both verified files, even if one cannot be moved back.
                $rollbackFailed = $true
                $failedStage = "rollback"
                throw
            }
            throw
        }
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
        }
    }

    Write-Host ""
    Write-Host "[OK] Installed omp to $OutPath" -ForegroundColor Green
    Configure-BashShell
    Complete-InstallEnvironment -InstalledPath $OutPath | Out-Null
    } catch {
        if ($_.Exception -isnot [System.Management.Automation.PipelineStoppedException]) {
            if ($candidateAvailable) {
                $failure = $_
                if (-not $failedStage) { $failedStage = $script:InstallStage }
                Write-Host ""
                Write-Host "[错误] OMP 安装未完成。失败阶段：$failedStage" -ForegroundColor Red
                Write-Host "原因：$($failure.Exception.Message)"
                Write-Host "错误类型：$($failure.Exception.GetType().FullName)，错误码：$($failure.Exception.HResult)"
                if ($swapFailure -and $rollbackFailed) { Write-Host "回滚前的替换错误：$($swapFailure.Exception.Message)" }
                Write-Host "安装目标：$OutPath"
                $targetLiteral = "'" + $OutPath.Replace("'", "''") + "'"
                if ($installed) {
                    Write-Host "新版文件已安装，但后续配置未完成。可用完整路径运行："
                    Write-Host "& $targetLiteral --version"
                    Write-Host "& $targetLiteral"
                } elseif ($verified -and (Test-Path -LiteralPath $TmpPath -PathType Leaf)) {
                    $candidateLiteral = "'" + $TmpPath.Replace("'", "''") + "'"
                    Write-Host "已保留校验通过的文件：$TmpPath"
                    if (-not $SourceRoot) { Write-Host "重新运行相同的安装命令时，若 CNB 附件未变，安装器会复用该文件。也可先用完整路径运行：" }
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
                    if ($installed) {
                        $candidateLiteral = "'" + $TmpPath.Replace("'", "''") + "'"
                        Write-Host "[IO.File]::Move($targetLiteral, $candidateLiteral)"
                    }
                    Write-Host "try { [IO.File]::Move($oldLiteral, $targetLiteral); Remove-Item -LiteralPath $guardLiteral -Force } catch { throw }"
                } elseif (-not $installed -and $verified -and (Test-Path -LiteralPath $OutPath -PathType Leaf)) {
                    Write-Host "原安装仍可使用：$OutPath"
                }
                $installLiteral = "'" + $InstallDir.Replace("'", "''") + "'"
                $releaseLiteral = "'" + $ReleaseTag.Replace("'", "''") + "'"
                if ($InstallerSourcePath) {
                    $retryLiteral = "'" + $InstallerSourcePath.Replace("'", "''") + "'"
                    Write-Host "解决上述问题后，用以下命令重试："
                    $mode = if ($SourceRoot) { "-Source" } else { "-Binary" }
                    Write-Host "`$env:PI_INSTALL_DIR = $installLiteral; & $retryLiteral $mode -Ref $releaseLiteral"
                } else {
                    Write-Host "解决上述问题后，重新执行刚才的安装命令，并使用同一安装目录及版本。"
                }
                Write-Host "重试成功后，检查已安装文件及 PATH 中实际运行的 OMP："
                Write-Host "& $targetLiteral --version; Get-Command omp; omp --version"
            }
        }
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
        return $false
    }
}

# Remove the binary this script installs. The installer also creates
# $InstallDir and adds it to the user PATH; undo both only when the current
# Windows account recorded ownership. Report removed and recoverable files separately.
function Uninstall-Binary {
    $InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
    $exe = Join-Path $InstallDir "omp.exe"
    if (Test-Path -LiteralPath $exe -PathType Container) {
        throw "Refusing to remove a directory at $exe"
    }
    # Discover an active installer before removing files it may still need.
    $lockPath = Join-Path $InstallDir ".omp.install.lock"
    $lockHandle = Enter-UninstallLock $InstallDir
    $lockRemoved = $true
    $recoveryImages = @()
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
            $recoveryImages = @(Clear-InstallAsides -ReportRecovery)
        }
        if ($lockHandle) {
            if ($lockHandle.Length -ne 0) {
                Write-Host "[WARN] $lockPath is not an empty installer lock; leaving it in place." -ForegroundColor Yellow
                $lockRemoved = $false
            } else {
                try {
                    [IO.File]::Delete($lockPath)
                } catch [IO.IOException], [UnauthorizedAccessException] {
                    Write-Host "[WARN] $lockPath cannot be removed; keeping the install directory." -ForegroundColor Yellow
                    $lockRemoved = $false
                }
            }
        }
    } finally {
        if ($lockHandle) { $lockHandle.Dispose() }
    }
    if ($lockRemoved -and (Test-Path -LiteralPath $InstallDir -PathType Container) -and
        -not (Get-ChildItem -LiteralPath $InstallDir -Force | Select-Object -First 1)) {
        $null = Remove-EmptyInstallDirectory $InstallDir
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
    return @{ Removed = $found; RecoveryImages = $recoveryImages }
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
    if (-not $Purge) {
        $confirmed = $false
        if (Test-InstallPromptAvailable) {
            Write-Host ""
            Write-Host "omp's state is stored in $stateRoot"
            Write-Host "It holds your sessions, settings, credentials, caches and the git"
            Write-Host "worktrees omp created, which may contain uncommitted work."
            Write-Host "This deletes the entire directory, including nested directories such as custom OMP_CONFIG_ROOTs."
            $answer = Read-Host "Delete it too? [y/N]"
            $confirmed = $answer -match '^(y|yes)$'
        }
        if (-not $confirmed) {
            Write-Host ""
            Write-Host "Kept omp's state (sessions, settings, credentials, caches, worktrees) in $stateRoot"
            Write-Host "Use -Purge only if neither the state directory nor any parent directory is linked."
            return
        }
    }

    for ($dir = Get-Item -LiteralPath $stateRoot -Force; $dir; $dir = $dir.Parent) {
        if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Refusing to delete omp's state through the linked directory $($dir.FullName). Your state at $stateRoot was kept."
        }
    }

    if ($Purge) {
        Write-Host "Purging the entire state directory, including nested directories such as custom OMP_CONFIG_ROOTs."
    }
    Remove-OmpPath $stateRoot
    Write-Host "[OK] Deleted omp's state" -ForegroundColor Green
}

function Uninstall-Omp {
    $binary = Uninstall-Binary
    $removed = $binary.Removed
    foreach ($image in $binary.RecoveryImages) {
        Write-Host "[WARN] Kept a standalone OMP recovery executable and its rollback marker: $image" -ForegroundColor Yellow
    }
    if (Uninstall-BunPackage) {
        $removed = $true
    }
    if (Uninstall-NpmPackage) {
        $removed = $true
    }

    if ($removed) {
        Write-Host ""
        Write-Host "[OK] Uninstalled omp" -ForegroundColor Green
    } elseif (-not $binary.RecoveryImages.Count) {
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
    Set-InstallStage "source"
    if (-not (Test-BunInstalled)) {
        if ($Ref) { throw "Bun $MinimumBunVersion or newer is required for -Source -Ref." }
        Install-Bun
    }
    Assert-BunVersion $MinimumBunVersion
    Install-ViaBun
} else {
    Install-Binary
}
'@))
