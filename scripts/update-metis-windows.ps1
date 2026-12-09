<#
.SYNOPSIS
Smoothly updates metis.exe on Windows using atomic Rename-Aside replacement.

.DESCRIPTION
Stages the new metis.exe on the same NTFS volume as the target executable,
renames any running metis.exe aside to `<TargetExe>.old.<PID>-<rand>`, moves the
staged binary into place, and rolls back automatically if the final rename
fails. If the previous process still holds `<TargetExe>.old.<PID>-<rand>`, the
file is left in place and automatically removed on the next metis.exe startup.

.PARAMETER SourcePath
Path to a replacement metis.exe file or a .zip archive containing metis.exe.

.PARAMETER TargetExe
Destination path of metis.exe. Defaults to `metis.exe` resolved from PATH, or
`$env:LOCALAPPDATA\Metis\bin\metis.exe` if not currently on PATH.

.PARAMETER DryRun
Validate inputs and print planned file operations without modifying the target.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$SourcePath,

    [string]$TargetExe,

    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Resolve-TargetExe {
    param([string]$RequestedTarget)

    if (-not [string]::IsNullOrWhiteSpace($RequestedTarget)) {
        return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RequestedTarget)
    }

    $command = Get-Command -Name 'metis.exe' -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($null -ne $command -and -not [string]::IsNullOrWhiteSpace($command.Source)) {
        return [System.IO.Path]::GetFullPath($command.Source)
    }

    if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        throw 'Cannot determine default TargetExe because LOCALAPPDATA is unset. Pass -TargetExe explicitly.'
    }

    return [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Metis\bin\metis.exe'))
}

function Remove-StaleBackups {
    param(
        [string]$TargetDirectory,
        [string]$ExeName,
        [switch]$DryRun
    )

    if (-not (Test-Path -LiteralPath $TargetDirectory -PathType Container)) {
        return
    }

    $oldExact = "$ExeName.old"
    $oldPrefix = "$oldExact."

    foreach ($item in Get-ChildItem -LiteralPath $TargetDirectory -Force -ErrorAction SilentlyContinue) {
        if ($item.PSIsContainer) {
            continue
        }
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            continue
        }

        $isBackup = $item.Name.Equals($oldExact, [System.StringComparison]::OrdinalIgnoreCase) -or
            $item.Name.StartsWith($oldPrefix, [System.StringComparison]::OrdinalIgnoreCase)
        if (-not $isBackup) {
            continue
        }

        if ($DryRun) {
            Write-Host "[DryRun] Remove stale backup: $($item.FullName)"
            continue
        }

        try {
            Remove-Item -LiteralPath $item.FullName -Force -ErrorAction Stop
        }
        catch {
            Write-Verbose "Skipping locked stale backup '$($item.FullName)': $($_.Exception.Message)"
        }
    }
}

$resolvedSourceItem = Resolve-Path -LiteralPath $SourcePath -ErrorAction Stop
$resolvedSource = $resolvedSourceItem.ProviderPath

if (-not (Test-Path -LiteralPath $resolvedSource -PathType Leaf)) {
    throw "SourcePath must be an existing .exe or .zip file: $resolvedSource"
}

$resolvedTarget = Resolve-TargetExe -RequestedTarget $TargetExe
if (Test-Path -LiteralPath $resolvedTarget -PathType Container) {
    throw "TargetExe must be a file path, not a directory: $resolvedTarget"
}

$targetDir = Split-Path -Path $resolvedTarget -Parent
$targetName = Split-Path -Path $resolvedTarget -Leaf

if ([string]::IsNullOrWhiteSpace($targetDir) -or [string]::IsNullOrWhiteSpace($targetName)) {
    throw "Invalid TargetExe path: $resolvedTarget"
}

$runSuffix = "$PID-$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
$stagedExe = "$resolvedTarget.new.$runSuffix"
$backupExe = "$resolvedTarget.old.$runSuffix"
$zipArchive = $null
$zipEntry = $null
$sourceExe = $null

try {
    $extension = [System.IO.Path]::GetExtension($resolvedSource)
    if ($extension.Equals('.zip', [System.StringComparison]::OrdinalIgnoreCase)) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zipArchive = [System.IO.Compression.ZipFile]::OpenRead($resolvedSource)

        $candidates = @(
            foreach ($entry in $zipArchive.Entries) {
                if ($entry.Name.Equals('metis.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
                    $entry
                }
            }
        )
        if ($candidates.Count -eq 0) {
            throw "Archive does not contain metis.exe: $resolvedSource"
        }
        if ($candidates.Count -gt 1) {
            $paths = ($candidates | ForEach-Object { $_.FullName }) -join ', '
            throw "Archive contains multiple metis.exe entries (ambiguous): $paths"
        }

        $zipEntry = $candidates[0]
        $sourceDescription = "${resolvedSource}!$($zipEntry.FullName)"
    }
    elseif ($extension.Equals('.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
        $sourceExe = $resolvedSource
        $sourceDescription = $sourceExe
    }
    else {
        throw "Unsupported SourcePath extension '$extension'. Expected .exe or .zip: $resolvedSource"
    }

    if ($null -ne $sourceExe -and $sourceExe.Equals($resolvedTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "SourcePath and TargetExe point to the same file: $resolvedTarget"
    }

    $targetExists = Test-Path -LiteralPath $resolvedTarget -PathType Leaf

    if ($DryRun) {
        Write-Host "[DryRun] Source binary: $sourceDescription"
        Write-Host "[DryRun] Target binary: $resolvedTarget"
        if (-not (Test-Path -LiteralPath $targetDir -PathType Container)) {
            Write-Host "[DryRun] Create directory: $targetDir"
        }
        Write-Host "[DryRun] Stage binary on same volume: $stagedExe"
        Remove-StaleBackups -TargetDirectory $targetDir -ExeName $targetName -DryRun
        if ($targetExists) {
            Write-Host "[DryRun] Rename aside running target: $resolvedTarget -> $backupExe"
        }
        Write-Host "[DryRun] Move staged binary into place: $stagedExe -> $resolvedTarget"
        if ($targetExists) {
            Write-Host "[DryRun] Best-effort remove backup: $backupExe"
        }
        return
    }

    if (-not (Test-Path -LiteralPath $targetDir -PathType Container)) {
        New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    }

    # Stage inside the target directory so the final move stays on the same NTFS volume.
    if ($null -ne $zipEntry) {
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($zipEntry, $stagedExe, $true)
    }
    else {
        Copy-Item -LiteralPath $sourceExe -Destination $stagedExe -Force
    }

    Remove-StaleBackups -TargetDirectory $targetDir -ExeName $targetName

    $movedAside = $false
    if ($targetExists) {
        Move-Item -LiteralPath $resolvedTarget -Destination $backupExe -Force
        $movedAside = $true
    }

    try {
        Move-Item -LiteralPath $stagedExe -Destination $resolvedTarget -Force
    }
    catch {
        $swapError = $_
        if (Test-Path -LiteralPath $stagedExe -PathType Leaf) {
            Remove-Item -LiteralPath $stagedExe -Force -ErrorAction SilentlyContinue
        }
        if ($movedAside -and (Test-Path -LiteralPath $backupExe -PathType Leaf)) {
            try {
                Move-Item -LiteralPath $backupExe -Destination $resolvedTarget -Force
            }
            catch {
                throw "Failed to install new metis.exe ($($swapError.Exception.Message)), and rollback from '$backupExe' also failed: $($_.Exception.Message)"
            }
        }
        throw "Failed to install new metis.exe; rolled back to previous binary. Original error: $($swapError.Exception.Message)"
    }

    $backupKept = $false
    if ($movedAside -and (Test-Path -LiteralPath $backupExe -PathType Leaf)) {
        try {
            Remove-Item -LiteralPath $backupExe -Force -ErrorAction Stop
        }
        catch {
            $backupKept = $true
        }
    }

    Write-Host "Updated metis.exe at: $resolvedTarget"
    if ($backupKept) {
        Write-Host "Previous binary is still in use and was kept at: $backupExe"
        Write-Host 'Restart Metis to switch to the updated version; stale .old files will be cleaned up automatically on startup.'
    }
    else {
        Write-Host 'Next step: restart any running Metis window to use the updated version.'
    }
}
finally {
    if ($null -ne $zipArchive) {
        $zipArchive.Dispose()
    }
    if (Test-Path -LiteralPath $stagedExe -PathType Leaf) {
        Remove-Item -LiteralPath $stagedExe -Force -ErrorAction SilentlyContinue
    }
}
