#Requires -Version 5.1
<#
.SYNOPSIS
    Isolated regression checks for the install.ps1 force-kill wait loop.

.DESCRIPTION
    Loads only the named functions from install.ps1 via PowerShell AST (the main
    install/uninstall flow is never executed) and replaces process collaborators
    with in-process stubs. Run with: pwsh -NoProfile -File scripts/install-tests/install-ps1.test.ps1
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
    'Wait-InstallTargetProcessesExit'
    'Request-InstallForceKill'
    'Invoke-InstallStepWithConfirmation'
    'Request-InstallRetry'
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

Test-WaitExitsWhenProcessesAreGone
Test-WaitStopsOnWatchdogRestart
Test-WaitKeepsRetryingWhileProgressIsMade
Test-ForceKillConsentIsPerDirectory

Write-Host ""
Write-Host "Passed: $script:Passed, Failed: $script:Failed"
if ($script:Failed) { exit 1 }
