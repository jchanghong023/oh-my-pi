#Requires -Version 5.1
<#
.SYNOPSIS
    Isolated Windows installer regression checks (no real install, PATH change, or process stop).

.DESCRIPTION
    Loads only the named functions from install.ps1 via PowerShell AST (the main
    install/uninstall entrypoint is never executed). Individual functions use
    stubs and disposable files. Run with: pwsh -NoProfile -File scripts/install-tests/install-ps1.test.ps1
#>
$ErrorActionPreference = 'Stop'

$script:Passed = 0
$script:Failed = 0

function Assert-Equal {
    param($Expected, $Actual, [string]$Name)
    if ("$Expected" -ceq "$Actual") {
        $script:Passed++
        Write-Host "PASS: $Name"
    } else {
        $script:Failed++
        Write-Host "FAIL: $Name (expected '$Expected', got '$Actual')" -ForegroundColor Red
    }
}

function Assert-True {
    param([bool]$Condition, [string]$Name)
    if ($Condition) {
        $script:Passed++
        Write-Host "PASS: $Name"
    } else {
        $script:Failed++
        Write-Host "FAIL: $Name" -ForegroundColor Red
    }
}

# Load ONLY the named functions via PowerShell AST. No top-level statement from
# install.ps1 is ever executed, so a renamed delimiter, a moved main flow or a
# new top-level call cannot trigger a real install/network check. Missing
# functions or any non-function statement fail closed before anything runs.
$installScript = Join-Path (Split-Path -Parent $PSScriptRoot) 'install.ps1'
$parseErrors = $null
$tokens = $null
# install.ps1 is BOM-free UTF-8, which Windows PowerShell 5.1 misreads as ANSI
# in ParseFile; read it as UTF-8 first, as the installer itself does.
$installSource = [IO.File]::ReadAllText($installScript, [Text.Encoding]::UTF8)
$installAst = [System.Management.Automation.Language.Parser]::ParseInput($installSource, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw "install.ps1 does not parse: $($parseErrors[0].Message)" }
# The installer keeps its real body in a single-quoted here-string. Locate that
# node by syntax (not by delimiter text), so renaming a delimiter cannot make
# this test execute a different region of the file.
$hereStrings = @($installAst.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.StringConstantExpressionAst] -and
    $node.Extent.Text.StartsWith("@'")
}, $true))
if ($hereStrings.Count -ne 1) { throw "Expected exactly one literal here-string body in install.ps1, found $($hereStrings.Count)" }
$bodyParseErrors = $null
$bodyAst = [System.Management.Automation.Language.Parser]::ParseInput($hereStrings[0].Value, [ref]$tokens, [ref]$bodyParseErrors).EndBlock
if ($bodyParseErrors.Count) { throw "install.ps1 body does not parse: $($bodyParseErrors[0].Message)" }
$requiredFunctions = @(
    'Clear-InstallAsides'
    'Wait-InstallTargetProcessesExit'
    'Request-InstallForceKill'
    'Confirm-InstallAction'
    'Invoke-InstallStepWithConfirmation'
    'Request-InstallRetry'
    'Close-RunningOmpBeforeInstall'
    'Complete-InstallEnvironment'
    'Get-ExplicitConfigRoot'
    'Get-InstallFileSha256'
    'Get-InstallTargetProcesses'
    'Get-InstallDirectoryFinalPath'
    'Test-InstallProcessDirectory'
    'Stop-InstallTargetProcesses'
    'Install-Binary'
    'Install-ViaBun'
    'Invoke-Native'
    'Test-GitInstalled'
    'Get-CandidateBinaryVersion'
    'Assert-SourceCandidate'
    'Move-InstallFile'
    'Move-InstallFileWithRetry'
    'Remove-EmptyInstallDirectory'
    'Remove-OmpState'
    'Set-InstallStage'
    'Test-InstalledBinaryCurrent'
    'Test-CnbReleaseIdentity'
    'Test-CnbRepository'
    'Test-CnbReleaseTag'
    'Uninstall-Binary'
    'Uninstall-Omp'
    'Write-InstallMoveBlockers'
)
$definitions = @($bodyAst.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $requiredFunctions -contains $node.Name
}, $true))
foreach ($name in $requiredFunctions) {
    if (-not @($definitions | Where-Object Name -eq $name).Count) {
        throw "Required function '$name' is missing from install.ps1"
    }
}
$body = ($definitions | ForEach-Object { $_.Extent.Text }) -join "`n"
$loadBlock = [ScriptBlock]::Create($body)
$unexpected = @($loadBlock.Ast.EndBlock.Statements | Where-Object {
    $_ -isnot [System.Management.Automation.Language.FunctionDefinitionAst]
})
if ($unexpected.Count) { throw "Refusing to load non-function statements from install.ps1" }
. $loadBlock

function Test-FindsOnlyOmpImagesInInstallDirectory {
    # Model a case-sensitive parent without changing the volume configuration.
    function Get-InstallDirectoryFinalPath { param($Directory) return $Directory }
    $BinaryName = 'omp-windows-x64.exe'
    function Get-CimInstance {
        param($ClassName, $Property, $ErrorAction)
        @(
            [pscustomobject]@{ ProcessId = 1; ExecutablePath = 'C:\omp\omp.exe' }
            [pscustomobject]@{ ProcessId = 2; ExecutablePath = "C:\omp\$BinaryName" }
            [pscustomobject]@{ ProcessId = 3; ExecutablePath = 'C:\omp\omp.exe.42.bak' }
            [pscustomobject]@{ ProcessId = 4; ExecutablePath = 'C:\omp\.omp.old.0123456789abcdef0123456789abcdef.exe' }
            [pscustomobject]@{ ProcessId = 5; ExecutablePath = 'C:\omp\.omp.tmp.123.0123456789abcdef0123456789abcdef.exe' }
            [pscustomobject]@{ ProcessId = 6; ExecutablePath = 'C:\omp\.omp.old.notes.exe' }
            [pscustomobject]@{ ProcessId = 7; ExecutablePath = "C:\other\$BinaryName" }
            [pscustomobject]@{ ProcessId = 8; ExecutablePath = 'C:\OMP\omp.exe' }
        )
    }

    $targets = @(Get-InstallTargetProcesses -InstallDirectory 'C:\omp')
    Assert-Equal '1,2,3,4,5' ($targets.ProcessId -join ',') 'only target-directory OMP launchers and generated artifacts are eligible to be stopped'
    $script:Stops = 0
    function Get-Process { return [pscustomobject]@{ Path = 'C:\OMP\omp.exe'; Handle = 1 } }
    function Stop-Process { $script:Stops++ }
    Stop-InstallTargetProcesses -InstallDirectory 'C:\omp' -Targets @($targets[0])
    Assert-Equal 0 $script:Stops 'a PID now belonging to a case-distinct sibling is not stopped'
}

function Test-WaitExitsWhenProcessesAreGone {
    $initial = @([pscustomobject]@{ ProcessId = 10; ExecutablePath = 'C:\omp\omp.exe' })
    $script:ForceCalls = 0
    $script:PromptCalls = 0
    function Get-InstallTargetProcesses {
        param([string]$InstallDirectory)
        return @()
    }
    function Stop-InstallTargetProcesses { param([string]$InstallDirectory, [object[]]$Targets) }
    function Request-InstallForceKill { param([string]$Destination, [object[]]$Targets) $script:ForceCalls++; return $true }
    function Confirm-InstallAction { param([string]$Question) $script:PromptCalls++; return $false }

    $threw = $false
    try { Wait-InstallTargetProcessesExit -InstallDirectory 'C:\omp' -Targets $initial } catch { $threw = $true }
    Assert-True (-not $threw) 'wait loop exits once no in-scope process remains'
    Assert-Equal 0 $script:ForceCalls 'no force-kill request when the first recheck is clean'
}

function Test-WaitStopsOnWatchdogRestart {
    # A watchdog restarts omp under a fresh PID each time; the count never drops.
    $script:Checks = 0
    $script:Stops = 0
    $script:ForceCalls = 0
    $script:PromptCalls = 0
    function Get-InstallTargetProcesses {
        param([string]$InstallDirectory)
        $script:Checks++
        $nextPid = 100 + $script:Checks
        return @([pscustomobject]@{ ProcessId = $nextPid; ExecutablePath = 'C:\omp\omp.exe' })
    }
    function Stop-InstallTargetProcesses { param([string]$InstallDirectory, [object[]]$Targets) $script:Stops++ }
    function Request-InstallForceKill { param([string]$Destination, [object[]]$Targets) $script:ForceCalls++; return $true }
    function Confirm-InstallAction { param([string]$Question) $script:PromptCalls++; return $false }

    $message = ''
    try {
        Wait-InstallTargetProcessesExit -InstallDirectory 'C:\omp' `
            -Targets @([pscustomobject]@{ ProcessId = 100; ExecutablePath = 'C:\omp\omp.exe' })
    } catch { $message = $_.Exception.Message }

    Assert-True ($message -like '*没有进展*') 'stalled loop ends with a failure summary'
    Assert-Equal 3 $script:Stops 'at most three forced attempts before stopping'
    Assert-Equal 2 $script:ForceCalls 'stalled retries do not re-ask for force-kill consent'
    Assert-Equal 1 $script:PromptCalls 'only the generic manual-retry/exit prompt is shown'
}

function Test-WaitKeepsRetryingWhileProgressIsMade {
    # Two processes, one ended per cycle: 2 -> 1 -> 0 must not be treated as a stall.
    $script:Remaining = @(
        [pscustomobject]@{ ProcessId = 1; ExecutablePath = 'C:\omp\omp.exe' },
        [pscustomobject]@{ ProcessId = 2; ExecutablePath = 'C:\omp\omp.exe' }
    )
    $script:ForceCalls = 0
    function Get-InstallTargetProcesses {
        param([string]$InstallDirectory)
        if ($script:Remaining.Count -gt 1) { $script:Remaining = @($script:Remaining[1..($script:Remaining.Count - 1)]) }
        else { $script:Remaining = @() }
        return $script:Remaining
    }
    function Stop-InstallTargetProcesses { param([string]$InstallDirectory, [object[]]$Targets) }
    function Request-InstallForceKill { param([string]$Destination, [object[]]$Targets) $script:ForceCalls++; return $true }
    function Confirm-InstallAction { param([string]$Question) return $false }

    $threw = $false
    try { Wait-InstallTargetProcessesExit -InstallDirectory 'C:\omp' -Targets $script:Remaining } catch { $threw = $true }
    Assert-True (-not $threw) 'progress (fewer processes) keeps the retry loop alive until clean'
    Assert-Equal 1 $script:ForceCalls 'reused consent covers the progress retry'
}

function Test-ForceKillConsentIsPerDirectory {
    $script:InstallForceKillApprovedDirectory = $null
    $script:Prompts = 0
    function Test-InstallPromptAvailable { return $true }
    function Confirm-InstallAction { param([string]$Question) $script:Prompts++; return $true }
    $targets = @([pscustomobject]@{ ProcessId = 1; ExecutablePath = 'C:\a\omp.exe' })

    $first = Request-InstallForceKill -Destination 'C:\a\omp.exe' -Targets $targets
    $second = Request-InstallForceKill -Destination 'C:\a\omp.exe' -Targets $targets
    $other = Request-InstallForceKill -Destination 'C:\b\omp.exe' -Targets @()

    Assert-True ($first -and $second -and $other) 'force-kill consent decisions are returned'
    Assert-Equal 2 $script:Prompts 'same directory reuses consent; a different directory asks once'
}

function Test-BinaryInstallOccupancy {
    param([string]$InstallDir, [string]$ProcessDirectory, [int]$OccupiedAt = 3)
    $old = Join-Path $InstallDir 'omp.exe'
    [IO.File]::WriteAllText($old, 'old release')
    $publishedAt = [DateTimeOffset]::Parse('2026-07-24T02:00:00Z').UtcDateTime
    [IO.File]::SetLastWriteTimeUtc($old, $publishedAt.AddDays(1))
    $BinaryName = 'omp-test.exe'
    $CnbHost = 'example.invalid'
    $Ref = 'stable'
    $script:InstallForceKillApprovedDirectory = $null
    $script:Checks = 0
    $script:Stops = 0
    $script:TestExecutable = $old
    function Get-CnbReleaseSource { return @{ repo = 'example/omp'; tag = 'stable' } }
    function Invoke-InstallWebRequest {
        param($Uri, $TimeoutSec, $Headers, [switch]$Redirect)
        if ($Redirect) { return @{ status = 302; location = 'https://example.invalid/download' } }
        return @{
            tag_name = 'stable'; assets = @(@{
                name = $BinaryName; hash_algo = 'sha256'; hash_value = $candidateHash
                updated_at = $publishedAt; size = $assetSize
            })
        }
    }
    function Find-RetainedInstallCandidate {}
    function Save-InstallBinary {
        param($Uri, $OutFile)
        [IO.File]::WriteAllText($OutFile, 'new release')
    }
    function Get-CandidateBinaryVersion { return '1.0.0' }
    function Test-InstallPromptAvailable { return [bool]$ProcessDirectory }
    function Get-Process { $script:Stops++; throw 'Unexpected process lookup' }
    function Stop-Process { $script:Stops++ }
    $prompts = [Collections.Generic.List[string]]::new()
    function Read-Host { param($Prompt) $prompts.Add($Prompt); return 'n' }
    if ($ProcessDirectory) {
        $script:TestExecutable = Join-Path $ProcessDirectory 'omp.exe'
        $other = Split-Path -Parent $InstallDir
    }
    function Get-CimInstance {
        param($ClassName, $Property, $ErrorAction)
        if ($ProcessDirectory) {
            [pscustomobject]@{ ProcessId = 23456; ExecutablePath = (Join-Path $other 'omp.exe') }
            [pscustomobject]@{ ProcessId = 34567; ExecutablePath = (Join-Path $other 'gone\omp.exe') }
        }
        if (++$script:Checks -eq $OccupiedAt) {
            [pscustomobject]@{ ProcessId = 12345; ExecutablePath = $script:TestExecutable }
        }
    }
    function Clear-InstallAsides { throw 'cancelled replacement must not commit or clean up the old image' }

    # Use trusted fixture metadata, not a download or an executable probe.
    $fixture = Join-Path $InstallDir 'fixture'
    [IO.File]::WriteAllText($fixture, 'new release')
    $candidateHash = Get-InstallFileSha256 $fixture
    $assetSize = (Get-Item -LiteralPath $fixture).Length
    $output = & {
        try { Install-Binary } catch { Write-Host $_.Exception.Message }
    } 6>&1
    $output = $output -join "`n"

    if ($ProcessDirectory) {
        Assert-True ($output.Contains("PID=12345，映像=$script:TestExecutable")) "junction occupancy lists the target image at check $OccupiedAt"
        Assert-True ($output -notmatch 'PID=(23456|34567)') 'other and vanished directories are not listed'
        Assert-True ($prompts.Count -eq 1 -and $prompts[0] -match '强制结束') 'only asks whether to stop the target'
        Assert-True ($output -match '请先正常退出') 'declining gives normal exit instructions'
        Assert-Equal 0 $script:Stops 'declining stops no process'
        Assert-Equal 'old release' ([IO.File]::ReadAllText($old)) 'declining keeps the original executable'
        return
    }
    Assert-True ($output.Contains("PID=12345，映像=$old")) 'noninteractive cancellation lists the actual PID and image'
    Assert-True ($output -match '请先正常退出') 'noninteractive cancellation explains how to retry'
    Assert-Equal 0 $script:Stops 'late noninteractive cancellation does not attempt to stop processes'
    Assert-Equal 'old release' ([IO.File]::ReadAllText($old)) 'late cancellation restores the original executable'
    $candidate = Get-ChildItem -LiteralPath $InstallDir -Filter '.omp.tmp.*.exe' -File
    Assert-Equal 'new release' ([IO.File]::ReadAllText($candidate.FullName)) 'late cancellation preserves the verified candidate'

    $identity = "https://$CnbHost/example/omp/-/releases/tags/stable"
    Assert-Equal $publishedAt ([IO.File]::GetLastWriteTimeUtc($candidate.FullName)) 'release marking preserves the publication timestamp'
    # The failed install above did not overwrite the newer unmarked file.
    Assert-True (Test-InstalledBinaryCurrent $old $identity $candidateHash $publishedAt) 'ordinary reinstall protects a newer file without a release stream'
    Assert-True (-not (Test-InstalledBinaryCurrent $old $identity $candidateHash $publishedAt -Exact)) 'explicit ref can select older bytes'
    Assert-True (Test-InstalledBinaryCurrent $candidate.FullName $identity $candidateHash $publishedAt) 'the same attachment does not require redownloading'
    if (Get-Item -LiteralPath $candidate.FullName -Stream OmpCnbRelease -ErrorAction SilentlyContinue) {
        Assert-True (Test-InstalledBinaryCurrent $candidate.FullName $identity ('0' * 64) $publishedAt.AddDays(-1)) 'older metadata from the same recorded release does not revert the installed file'
        $other = "https://$CnbHost/example/other/-/releases/tags/v1%2Bbuild%2Fstable"
        foreach ($invalid in @('  ', 'truncated', "$identity/other", "$other`nextra", $other.Replace('example/other', 'bad.git'), $other.Replace('v1', '..'))) {
            Set-Content -LiteralPath $old -Stream OmpCnbRelease -Value $invalid -Encoding Ascii
            [IO.File]::SetLastWriteTimeUtc($old, $publishedAt.AddDays(1))
            Assert-True (Test-InstalledBinaryCurrent $old $identity $candidateHash $publishedAt) 'malformed release record cannot authorize a downgrade'
        }
        Set-Content -LiteralPath $old -Stream OmpCnbRelease -Value $other -Encoding Ascii
        [IO.File]::SetLastWriteTimeUtc($old, $publishedAt.AddDays(1))
        Assert-True (-not (Test-InstalledBinaryCurrent $old $identity $candidateHash $publishedAt)) 'valid recorded source switch can select older bytes'
    }
    Assert-True (-not (Test-InstalledBinaryCurrent $candidate.FullName "$identity/other" ('0' * 64) $publishedAt)) 'an equal timestamp from another release cannot suppress installation'

    foreach ($invalidSize in @($null, 1)) {
        $assetSize = $invalidSize
        $script:Checks = 0
        $output = & {
            try { Install-Binary } catch { Write-Host $_.Exception.Message }
        } 6>&1 | Out-String
        $message = if ($null -eq $invalidSize) { 'does not provide a valid size' } else { 'candidate_size' }
        Assert-True ($output.Contains($message)) 'an absent or incorrect declared size rejects the release even with a valid SHA-256'
        Assert-Equal 'old release' ([IO.File]::ReadAllText($old)) 'a size failure keeps the original executable'
        Assert-Equal 0 $script:Checks 'a size failure stops before checking or closing running processes'
    }
}

function Test-PathFailureReportsCauseAndWorkaround {
    function Set-InstallEnvironment { throw 'fixture PATH guard in use' }
    $output = & { Complete-InstallEnvironment -InstalledPath "C:\test's omp\omp.exe" } 6>&1 | Out-String
    Assert-True ($output.Contains('fixture PATH guard in use')) 'partial installation reports the specific PATH failure'
    Assert-True ($output.Contains("& 'C:\test''s omp\omp.exe' --version")) 'partial installation shows a quoted full-path workaround'
}

function Test-RegisteredPathStillNeedsTerminalRestart {
    # A prior installer already added this directory to the user's PATH;
    # the still-open terminal has not inherited that change.
    function Set-InstallEnvironment { return $false }
    function Get-Command { param($Name, $CommandType, $ErrorAction) }
    $output = & { Complete-InstallEnvironment -InstalledPath 'C:\omp\omp.exe' } 6>&1
    Assert-True (($output -join "`n").Contains('Restart your terminal')) 'repeat install explains why the current terminal still cannot find omp'
}

function Test-RelativeUninstallUsesPowerShellLocation {
    param([string]$Sandbox)
    $InstallDir = 'relative-omp'
    $dotNetRoot = Join-Path $Sandbox 'dotnet'
    $shellRoot = Join-Path $Sandbox 'shell'
    $shellInstall = Join-Path $shellRoot $InstallDir
    $dotNetInstall = Join-Path $dotNetRoot $InstallDir
    $null = [IO.Directory]::CreateDirectory($shellInstall)
    $null = [IO.Directory]::CreateDirectory($dotNetInstall)
    [IO.File]::WriteAllText((Join-Path $shellInstall 'omp.exe'), 'fixture')
    function Enter-UninstallLock {
        param($InstallDirectory)
        return [IO.File]::Open((Join-Path $InstallDirectory '.omp.install.lock'), 'OpenOrCreate', 'ReadWrite', 'Delete')
    }
    function Remove-OmpPath { param($Path) Remove-Item -LiteralPath $Path }
    function Remove-UpdateLeftovers {}
    function Test-InstallPathOwnership { return $false }
    $packages = @{ bun = $true; npm = $true }
    function Uninstall-BunPackage { $packages.bun = $false; return $true }
    function Uninstall-NpmPackage { $packages.npm = $false; return $true }
    function Get-Command { param($Name, $CommandType, $ErrorAction) }
    function Remove-OmpState {}
    $oldDotNetRoot = [Environment]::CurrentDirectory
    Push-Location -LiteralPath $shellRoot
    try {
        [Environment]::CurrentDirectory = $dotNetRoot
        $output = & { Uninstall-Omp } 6>&1 | Out-String
        Assert-True ($output.Contains('[OK] Uninstalled omp')) 'uninstall finds the executable relative to PowerShell location'
        Assert-True (-not [IO.Directory]::Exists($shellInstall)) 'uninstall removes the now-empty target directory'
        Assert-True (-not $packages.bun -and -not $packages.npm) 'uninstall also removes both global packages'
        Assert-True ([IO.Directory]::Exists($dotNetInstall)) 'uninstall leaves the .NET current directory counterpart alone'

        $null = [IO.Directory]::CreateDirectory($shellInstall)
        $recovery = Join-Path $shellInstall ('.omp.old.' + ('a' * 32) + '.exe')
        [IO.File]::WriteAllText($recovery, 'old OMP')
        [IO.File]::WriteAllText("$recovery.rollback", '')
        $output = (& { Uninstall-Omp } 6>&1) -join "`n"
        Assert-True ($output.Contains($recovery) -and -not $output.Contains('No omp install found')) 'uninstall identifies the surviving recovery executable even with no omp.exe'
        Assert-Equal 'old OMP' ([IO.File]::ReadAllText($recovery)) 'uninstall keeps the recovery executable intact'
        Assert-True ([IO.File]::Exists("$recovery.rollback")) 'uninstall keeps the rollback marker'
    } finally {
        [Environment]::CurrentDirectory = $oldDotNetRoot
        Pop-Location
    }
}

function Test-UninstallKeepsLinkedState {
    param([string]$Sandbox, [switch]$LinkedProfile)
    $stored = [IO.Directory]::CreateDirectory((Join-Path $Sandbox 'stored')).FullName
    $fixtureProfile = Join-Path $Sandbox 'profile'
    if ($LinkedProfile) {
        $junction = $fixtureProfile
        $data = [IO.Directory]::CreateDirectory((Join-Path $stored '.omp')).FullName
    } else {
        $null = [IO.Directory]::CreateDirectory($fixtureProfile)
        $junction = Join-Path $fixtureProfile '.omp'
        $data = $stored
    }
    $state = Join-Path $data 'session.txt'
    [IO.File]::WriteAllText($state, 'saved session')

    $savedProfile = $env:USERPROFILE
    $savedConfigDir = $env:PI_CONFIG_DIR
    $savedConfigRoot = $env:OMP_CONFIG_ROOT
    $Purge = $false
    # Load only the orchestration and state decision; no real uninstall, PATH or process calls.
    function Uninstall-Binary { return @{ Removed = $true; RecoveryImages = @() } }
    function Uninstall-BunPackage { return $false }
    function Uninstall-NpmPackage { return $false }
    function Get-Command { param($Name, $CommandType, $ErrorAction) }
    function Test-InstallPromptAvailable { return [bool]$LinkedProfile }
    function Read-Host { param($Prompt) return 'n' }
    function Remove-OmpPath { param($Path) throw 'Unexpected state deletion' }

    try {
        $null = New-Item -ItemType Junction -Path $junction -Target $stored
        $env:USERPROFILE = $fixtureProfile
        $env:PI_CONFIG_DIR = $null
        $env:OMP_CONFIG_ROOT = $null
        $output = & {
            try { Uninstall-Omp }
            catch { Write-Host $_.Exception.Message }
        } 6>&1 | Out-String
        Assert-True ($output.Contains("Kept omp's state") -and $output -notmatch 'Refusing to delete') "uninstall reports kept linked state without a deletion error ($junction)"

        $Purge = $true
        $output = & {
            try { Uninstall-Omp }
            catch { Write-Host $_.Exception.Message }
        } 6>&1 | Out-String
        Assert-True ($output.Contains('[OK] Uninstalled omp') -and $output.Contains('through the linked directory') -and $output.Contains('was kept')) "purge reports the binary removed and linked state kept ($junction)"
        Assert-Equal 'saved session' ([IO.File]::ReadAllText($state)) "linked state contents remain unchanged ($junction)"
        if ($LinkedProfile) {
            $env:USERPROFILE = $stored
            $nested = [IO.Directory]::CreateDirectory((Join-Path $data 'work')).FullName
            $env:OMP_CONFIG_ROOT = [string][char]0xFEFF + $nested + [char]0x00A0
            $output = (& { Uninstall-Omp } 6>&1) -join "`n"
            Assert-True ($output.Contains("Keeping state for custom OMP_CONFIG_ROOT: $nested")) 'purge protects an explicit nested root with JavaScript trim whitespace'
        }
    } finally {
        $env:USERPROFILE = $savedProfile
        $env:PI_CONFIG_DIR = $savedConfigDir
        $env:OMP_CONFIG_ROOT = $savedConfigRoot
        if ([IO.Directory]::Exists($junction)) { [IO.Directory]::Delete($junction) }
    }
}

function Test-MoveFailureReportsLockingProcess {
    param([string]$Sandbox)
    $file = Join-Path $Sandbox 'locked fixture'
    $stream = [IO.File]::Open($file, 'CreateNew', 'ReadWrite', 'None')
    function Confirm-InstallAction { return $false }
    try {
        $output = & {
            try { Move-InstallFileWithRetry -Source $file -Destination "$file.moved" -Action 'test move' }
            catch { Write-Host $_.Exception.Message }
        } 6>&1 | Out-String
        Assert-True ($output.Contains("PID=$PID")) 'a sharing violation names the file-holding process even when retry is unavailable'
        Assert-True ([IO.File]::Exists($file)) 'diagnosing the lock does not modify the locked file'
    } finally { $stream.Dispose() }
}

Test-FindsOnlyOmpImagesInInstallDirectory
Test-WaitExitsWhenProcessesAreGone
Test-WaitStopsOnWatchdogRestart
Test-WaitKeepsRetryingWhileProgressIsMade
Test-ForceKillConsentIsPerDirectory
Test-PathFailureReportsCauseAndWorkaround
Test-RegisteredPathStillNeedsTerminalRestart
function Test-SourceInstall {
    param($Sandbox)
    $InstallDir = Join-Path $Sandbox 'source install'
    $tools = [IO.Directory]::CreateDirectory((Join-Path $Sandbox 'build tools')).FullName
    $Repo = 'fixture/repo'
    $Ref = 'fixture'
    $VersionPattern = '\d+\.\d+\.\d+'
    $exe = Join-Path $InstallDir 'omp.exe'
    $oldPath = $env:Path
    $oldTemp = $env:TMP
    $BinaryName = 'omp-windows-x64.exe'
    $script:InstallForceKillApprovedDirectory = $null
    function Test-InstallPromptAvailable { return $false }
    function Configure-BashShell {}
    function Set-InstallEnvironment { return $false }
    function Get-CimInstance {}
    # Limit external commands to disposable tools. Build a real tiny console
    # executable with the in-box .NET Framework compiler, not a PATH shim.
    [IO.File]::WriteAllText((Join-Path $tools 'git.cmd'), @'
@echo off
if not "%1"=="clone" exit /b 0
mkdir "%~7\packages\coding-agent"
echo {"version":"19.4.11-canary.1"}>"%~7\packages\coding-agent\package.json"
>"%~7\revision" echo %~5
exit /b 0
'@)
    [IO.File]::WriteAllText((Join-Path $tools 'cargo.cmd'), '@exit /b 0')
    [IO.File]::WriteAllText((Join-Path $tools 'bun.cmd'), @'
@echo off
if "%1"=="install" (
    mkdir packages\natives
    mkdir packages\coding-agent\dist
    exit /b 0
)
set /p revision=<revision
if "%*"=="--cwd=packages/natives run build" goto natives
if not "%*"=="--cwd=packages/coding-agent run build" exit /b 1
>"%~dp0compile-started-%revision%" echo started
set "built="
set /p built=<packages\natives\built
if not "%built%"=="%revision%" exit /b 1
copy "%~dp0fixture.exe" packages\coding-agent\dist\omp.exe >nul
copy revision "%~dp0scenario" >nul
>"%~dp0checkout" echo %CD%
exit /b 0

:natives
if "%revision%"=="build-failure" exit /b 1
copy revision packages\natives\built >nul
exit /b
'@)
    $fixture = Join-Path $tools 'fixture.cs'
    [IO.File]::WriteAllText($fixture, @'
using System;
using System.IO;
public class Program {
    public static int Main(string[] args) {
        string tools = Path.Combine(Environment.GetEnvironmentVariable("TMP"), "build tools");
        string scenario = File.ReadAllText(Path.Combine(tools, "scenario")).Trim();
        if (Directory.Exists(File.ReadAllText(Path.Combine(tools, "checkout")).Trim())) return 2;
        if (args[0] == "--version") {
            Console.WriteLine(scenario == "mismatch" ? "omp/19.4.11-Canary.1" : "omp/19.4.11-canary.1");
            return 0;
        }
        if (args[0] != "grep" || scenario == "native-failure") return 3;
        foreach (string key in new [] {"OMP_CONFIG_ROOT", "PI_NATIVES_DIR"}) {
            if (Path.GetDirectoryName(Environment.GetEnvironmentVariable(key)) != Environment.CurrentDirectory) return 4;
        }
        string text = File.ReadAllText(args[2]);
        if (text.Contains(args[1]) && scenario != "no-match") Console.WriteLine(text);
        return 0;
    }
}
'@)
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $compiler /nologo "/out:$tools\fixture.exe" $fixture
    if ($LASTEXITCODE -ne 0) { throw 'Failed to compile isolated source fixture' }
    try {
        $env:TMP = $Sandbox
        $env:Path = $tools
        [IO.Directory]::CreateDirectory($InstallDir) | Out-Null
        [IO.File]::WriteAllText($exe, 'previous')
        $failure = ''
        try { Install-ViaBun } catch { $failure = $_.Exception.Message }
        Assert-True ($failure -match 'rustc') 'missing compiler is identified'
        Assert-Equal 'previous' ([IO.File]::ReadAllText($exe)) 'missing compiler preserves existing install'
        [IO.File]::WriteAllText((Join-Path $tools 'rustc.cmd'), '@exit /b 0')
        foreach ($case in @(
            @{ Ref = 'build-failure'; Error = 'Native build failed' }
            @{ Ref = 'mismatch'; Error = 'Expected omp/19.4.11-canary.1' }
            @{ Ref = 'native-failure'; Error = 'native grep check' }
            @{ Ref = 'no-match'; Error = 'native grep check' }
        )) {
            $Ref = $case.Ref
            $failure = ''
            try { Install-ViaBun } catch { $failure = $_.Exception.Message }
            Assert-True ($failure.Contains($case.Error)) "$Ref rejected: $failure"
            if ($Ref -eq 'build-failure') {
                Assert-True (-not (Test-Path -LiteralPath (Join-Path $tools "compile-started-$Ref"))) 'native build failure stops before compiling omp'
            }
            Assert-Equal 'previous' ([IO.File]::ReadAllText($exe)) "$Ref preserves existing installation"
            Assert-Equal 0 (@(Get-ChildItem -LiteralPath $Sandbox -Directory -Filter 'omp-*').Count) "$Ref cleans checkout and probe"
            Assert-Equal 0 (@(Get-ChildItem -LiteralPath $InstallDir -Force -Filter '.omp.tmp.*').Count) "$Ref cleans invalid candidate"
        }
        $Ref = 'fixture'
        Install-ViaBun
        Assert-Equal 'omp/19.4.11-canary.1' (& $exe --version) 'source build launches outside temporary checkout'
        Assert-Equal 0 (@(Get-ChildItem -LiteralPath $Sandbox -Directory -Filter 'omp-*').Count) 'successful install cleans checkout and probe'
        $rejected = $false
        try { Get-CandidateBinaryVersion -TargetPath $exe } catch { $rejected = $true }
        Assert-True $rejected 'download verification still rejects a prerelease'
    } finally {
        $env:TMP = $oldTemp
        $env:Path = $oldPath
    }
}

$sandbox = Join-Path ([IO.Path]::GetTempPath()) ("omp-install-check-" + [Guid]::NewGuid().ToString("N"))
try {
    $install = [IO.Directory]::CreateDirectory((Join-Path $sandbox 'install')).FullName
    Assert-True (Test-InstallProcessDirectory $install (Join-Path $sandbox 'INSTALL\omp.exe')) 'case aliases of the same Windows directory still match'
    Test-BinaryInstallOccupancy $install
    foreach ($check in 1, 3) {
        $real = [IO.Directory]::CreateDirectory((Join-Path $sandbox "real-$check")).FullName
        $alias = Join-Path $sandbox "junction-$check"
        $null = New-Item -ItemType Junction -Path $alias -Target $real
        try {
            if ($check -eq 1) { Test-BinaryInstallOccupancy $alias $real $check }
            else { Test-BinaryInstallOccupancy $real $alias $check }
        } finally { [IO.Directory]::Delete($alias) }
    }
    Test-RelativeUninstallUsesPowerShellLocation $sandbox
    Test-UninstallKeepsLinkedState (Join-Path $sandbox 'linked-state')
    Test-UninstallKeepsLinkedState (Join-Path $sandbox 'linked-profile') -LinkedProfile
    Test-MoveFailureReportsLockingProcess $sandbox
    Test-SourceInstall $sandbox
} finally { Remove-Item -LiteralPath $sandbox -Recurse -Force }

Write-Host ""
Write-Host "Passed: $script:Passed, Failed: $script:Failed"
if ($script:Failed) { exit 1 }
