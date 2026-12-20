[CmdletBinding()]
param(
    [Parameter()]
    [ValidatePattern('^(latest|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$')]
    [string] $Version = "latest",

    [switch] $Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Stop-OmegaInstall {
    param([Parameter(Mandatory)][string] $Message)
    [Console]::Error.WriteLine("Omega install: $Message")
    exit 1
}

function Find-Executable {
    param([Parameter(Mandatory)][string[]] $Names)
    foreach ($Name in $Names) {
        $Command = Get-Command $Name -ErrorAction SilentlyContinue
        if ($null -ne $Command) {
            return $Command
        }
    }
    return $null
}

$Npm = Find-Executable @("npm.cmd", "npm")
if ($null -eq $Npm) {
    Stop-OmegaInstall "npm was not found. Install Node.js 22.18 or later from https://nodejs.org and run this script again."
}

if (-not $Uninstall) {
    $Node = Find-Executable @("node.exe", "node")
    if ($null -eq $Node) {
        Stop-OmegaInstall "Node.js was not found. Install Node.js 22.18 or later from https://nodejs.org and run this script again."
    }

    $NodeVersion = (& $Node.Source --version 2>&1 | Out-String).Trim()
    $VersionMatch = [regex]::Match($NodeVersion, '^v(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)')
    if ($LASTEXITCODE -ne 0 -or -not $VersionMatch.Success) {
        Stop-OmegaInstall "Could not read the Node.js version from '$NodeVersion'. Install Node.js 22.18 or later and run this script again."
    }

    $NodeMajor = [int] $VersionMatch.Groups["major"].Value
    $NodeMinor = [int] $VersionMatch.Groups["minor"].Value
    if ($NodeMajor -lt 22 -or ($NodeMajor -eq 22 -and $NodeMinor -lt 18)) {
        Stop-OmegaInstall "Node.js 22.18 or later is required; found $NodeVersion."
    }
}

$Package = "@future-agi/omega"
if ($Uninstall) {
    $Arguments = @("uninstall", "--global", $Package)
} else {
    $PackageSpec = if ($Version -eq "latest") { "$Package@latest" } else { "$Package@$Version" }
    $Arguments = @("install", "--global", $PackageSpec)
}

& $Npm.Source @Arguments
if ($LASTEXITCODE -ne 0) {
    $Action = if ($Uninstall) { "uninstall" } else { "install" }
    Stop-OmegaInstall "npm failed to $Action $Package."
}

if ($Uninstall) {
    Write-Output "Omega was uninstalled."
    exit 0
}

$NpmBin = if ($env:APPDATA) { Join-Path $env:APPDATA "npm" } else { $null }
if ($null -ne $NpmBin -and (Test-Path $NpmBin)) {
    $env:Path = "$NpmBin;$env:Path"
}

$Omega = Find-Executable @("omega.cmd", "omega")
if ($null -eq $Omega) {
    Write-Warning "Omega installed, but '$NpmBin' is not on this PowerShell session's PATH. Open a new terminal, then run 'omega --version'."
} else {
    Write-Output "Omega installed: $((& $Omega.Source --version 2>&1 | Out-String).Trim())"
}
