# Installs each .msi (install-msi) or .exe (install-nsis) directly in the installers directory as SYSTEM, the way an MDM runs a
# device-context install, checks the install scope, and uninstalls it again as SYSTEM.
# - MSI: `msiexec /i <file> /q`, the command line Intune runs for a line-of-business MSI: exactly one extra argument.
# - NSIS: `<file> /S`.
# SYSTEM through a scheduled task with the SYSTEM principal: session 0, no user profile but that of SYSTEM. Needs an elevated
# session, as a GitHub-hosted Windows runner has.
# env: CHECK, INSTALLERS, RESULTS
#
# Checks, each with its known-bad case in .github/workflows/mdm-readiness.yml:
# - "msi installs as SYSTEM" / "nsis installs as SYSTEM": the installer exits 0 (or 3010, restart required) (known-bad: a
#   truncated installer).
# - "msi per-machine": Windows Installer reports the product installed (ProductState 5) for the machine (AssignmentType 1), so
#   every user gets it and an MDM detection rule on the ProductCode finds it (known-bad: the default MSI, per user, which SYSTEM
#   installs into its own profile).
# - "nsis per-machine": the installer registered a new Uninstall entry in HKEY_LOCAL_MACHINE whose InstallLocation is not in the
#   profile of SYSTEM (known-bad: the default NSIS installer, per user).
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

function Get-CheckKind([string]$Check) {
  switch ($Check) {
    'install-msi' { return 'msi' }
    'install-nsis' { return 'nsis' }
    default { throw "Unknown check: $Check" }
  }
}

function Add-Result([string]$Status, [string]$Check, [string]$File, [string]$Message) {
  $line = ($Status, $Check, $File, ($Message -replace '[\t\r\n]+', ' ')) -join "`t"
  Add-Content -LiteralPath $env:RESULTS -Value $line -Encoding utf8
}

# The command line of `args` as the C runtime (and msiexec) splits it again
function Join-CommandLine([string[]]$Arguments) {
  ($Arguments | ForEach-Object {
    if ($_.Length -gt 0 -and $_ -notmatch '[\s"]') { $_ }
    else { '"' + (($_ -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"' }
  }) -join ' '
}

# Runs `file args` as LocalSystem and returns its exit code (the LastTaskResult of the task: the exit code of the program when it
# ran, or an HRESULT of Task Scheduler when it could not start it), or $timedOut after stopping a program that did not end within
# the timeout (e.g. one that waits for a click in session 0, where nobody sees it). 267009 (SCHED_S_TASK_RUNNING) and 267011
# (SCHED_S_TASK_HAS_NOT_RUN) mean that the program has not ended yet.
$timedOut = [long]::MinValue
$timeoutSeconds = 600
function Format-ExitCode([long]$Code) {
  if ($Code -eq $timedOut) { "did not end within $timeoutSeconds s" } else { "exited with code $Code" }
}

function Invoke-AsSystem([string]$File, [string[]]$Arguments) {
  $name = "electron-builder-mdm-test-$PID-$([DateTime]::UtcNow.Ticks)"
  $action = New-ScheduledTaskAction -Execute $File -Argument (Join-CommandLine $Arguments)
  $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds ($timeoutSeconds + 60))
  Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Settings $settings -Force | Out-Null
  try {
    Start-ScheduledTask -TaskName $name
    $deadline = (Get-Date).AddSeconds($timeoutSeconds)
    while ($true) {
      Start-Sleep -Milliseconds 500
      $state = (Get-ScheduledTask -TaskName $name).State
      $result = (Get-ScheduledTaskInfo -TaskName $name).LastTaskResult
      if ($state -eq 'Ready' -and $result -ne 267009 -and $result -ne 267011) { return [long]$result }
      if ((Get-Date) -gt $deadline) {
        Stop-ScheduledTask -TaskName $name
        Write-Host "$File $Arguments did not end within $timeoutSeconds s as SYSTEM (state $state, LastTaskResult $result): stopped"
        return $timedOut
      }
    }
  } finally {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
  }
}

# msiexec as SYSTEM, again while another installation holds the Windows Installer mutex (1618), as a Windows update can on a runner
$msiexecRetryDelaySeconds = 10
function Invoke-MsiexecAsSystem([string[]]$Arguments) {
  for ($attempt = 0; $attempt -lt 12; $attempt++) {
    $code = Invoke-AsSystem "$env:SystemRoot\System32\msiexec.exe" $Arguments
    if ($code -ne 1618) { return $code }
    Write-Host "another installation is in progress (1618), retrying in $msiexecRetryDelaySeconds s"
    Start-Sleep -Seconds $msiexecRetryDelaySeconds
  }
  return $code
}

function Invoke-Member($Target, [string]$Name, [string]$Kind, [object[]]$Arguments) {
  $Target.GetType().InvokeMember($Name, $Kind, $null, $Target, $Arguments)
}

# One property of the Property table of an MSI, or $null. OpenDatabase mode 0: read-only.
function Get-MsiProperty([string]$File, [string]$Property) {
  $installer = New-Object -ComObject WindowsInstaller.Installer
  $database = Invoke-Member $installer 'OpenDatabase' 'InvokeMethod' @($File, 0)
  $view = Invoke-Member $database 'OpenView' 'InvokeMethod' @("SELECT ``Value`` FROM ``Property`` WHERE ``Property`` = '$Property'")
  Invoke-Member $view 'Execute' 'InvokeMethod' $null | Out-Null
  $record = Invoke-Member $view 'Fetch' 'InvokeMethod' $null
  $value = if ($null -eq $record) { $null } else { Invoke-Member $record 'StringData' 'GetProperty' @(1) }
  Invoke-Member $view 'Close' 'InvokeMethod' $null | Out-Null
  return $value
}

# The ProductState of a product code (5: installed) and, when installed, its AssignmentType ('1': for the machine)
function Get-MsiProductScope([string]$ProductCode) {
  $windowsInstaller = New-Object -ComObject WindowsInstaller.Installer
  $state = Invoke-Member $windowsInstaller 'ProductState' 'GetProperty' @($ProductCode)
  $assignment = if ($state -eq 5) { Invoke-Member $windowsInstaller 'ProductInfo' 'GetProperty' @($ProductCode, 'AssignmentType') } else { $null }
  return @{ State = $state; Assignment = $assignment }
}

# The Uninstall keys: the 64-bit and 32-bit views of HKEY_LOCAL_MACHINE, and the key of SYSTEM (HKEY_USERS\S-1-5-18), where a
# per-user installer run as SYSTEM registers
$uninstallRoots = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
  'Registry::HKEY_USERS\S-1-5-18\Software\Microsoft\Windows\CurrentVersion\Uninstall'
)

function Get-UninstallKeys {
  foreach ($root in $uninstallRoots) {
    Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | ForEach-Object { $_.PSPath }
  }
}

function Get-RegistryValue([string]$Key, [string]$Name) {
  $values = Get-ItemProperty -LiteralPath $Key -ErrorAction SilentlyContinue
  if ($null -eq $values -or $null -eq $values.PSObject.Properties[$Name]) { return $null }
  return [string]$values.$Name
}

# `"C:\path\Uninstall App.exe" /allusers` -> file and arguments
function Split-CommandLine([string]$CommandLine) {
  if ($CommandLine -match '^\s*"([^"]+)"\s*(.*)$') { return @($Matches[1], $Matches[2]) }
  if ($CommandLine -match '^\s*(\S+)\s*(.*)$') { return @($Matches[1], $Matches[2]) }
  return @($CommandLine, '')
}

function Uninstall-NsisEntry([string]$Key) {
  $quiet = Get-RegistryValue $Key 'QuietUninstallString'
  $commandLine = if ($quiet) { $quiet } else { "$(Get-RegistryValue $Key 'UninstallString') /S" }
  $file, $arguments = Split-CommandLine $commandLine
  $argumentList = @($arguments -split '\s+' | Where-Object { $_ -ne '' })
  if ($argumentList -notcontains '/S') { $argumentList += '/S' }
  $code = Invoke-AsSystem $file $argumentList
  if ($code -ne 0) { Write-Host "::warning::$commandLine $(Format-ExitCode $code) as SYSTEM" }
  # the uninstaller goes on from a copy of itself: wait until it removed its Uninstall entry
  $deadline = (Get-Date).AddMinutes(2)
  while ((Test-Path -LiteralPath $Key) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
}

$systemProfiles = @("$env:SystemRoot\System32\config\systemprofile", "$env:SystemRoot\SysWOW64\config\systemprofile")

# Installs one MSI as SYSTEM, records "msi installs as SYSTEM" and "msi per-machine", and uninstalls it again
function Test-MsiInstaller([string]$File, [string]$Name) {
  $installCheck = 'msi installs as SYSTEM'
  $scopeCheck = 'msi per-machine'
  # read before the install: what is installed is uninstalled again by its ProductCode, also when a check below throws
  try {
    $productCode = Get-MsiProperty $File 'ProductCode'
  } catch {
    $productCode = $null
    Write-Host "Windows Installer cannot read the ProductCode: $_"
  }
  $code = Invoke-MsiexecAsSystem @('/i', $File, '/q')
  try {
    if ($code -ne 0 -and $code -ne 3010) {
      Add-Result 'failed' $installCheck $Name "msiexec /i <file> /q $(Format-ExitCode $code) as SYSTEM"
      return
    }
    Add-Result 'verified' $installCheck $Name "msiexec /i <file> /q exited with code $code as SYSTEM"
    if (-not $productCode) {
      Add-Result 'failed' $scopeCheck $Name 'Windows Installer cannot read the ProductCode of the MSI, so neither its install scope nor a detection rule can be checked, and it is not uninstalled'
      return
    }
    $scope = Get-MsiProductScope $productCode
    Write-Host "$productCode`: ProductState $($scope.State), AssignmentType $($scope.Assignment)"
    if ($scope.State -eq 5 -and $scope.Assignment -eq '1') {
      Add-Result 'verified' $scopeCheck $Name "installed for the machine ($productCode)"
    } else {
      Add-Result 'failed' $scopeCheck $Name "not installed for the machine (ProductState $($scope.State), AssignmentType $($scope.Assignment)): run as SYSTEM, a per-user MSI installs into the profile of SYSTEM, where no user and no detection rule on the ProductCode finds it. Set msi.perMachine: true, or deploy it in user context"
    }
  } finally {
    # also after a failed or stopped install, which may have left the product installed (1605: it is not installed)
    if ($productCode) {
      $uninstallCode = Invoke-MsiexecAsSystem @('/x', $productCode, '/q')
      if ($uninstallCode -ne 0 -and $uninstallCode -ne 3010 -and $uninstallCode -ne 1605) {
        Write-Host "::warning::msiexec /x $productCode /q $(Format-ExitCode $uninstallCode) as SYSTEM"
      }
    }
  }
}

# Runs one NSIS installer with /S as SYSTEM, records "nsis installs as SYSTEM" and "nsis per-machine", and uninstalls what it
# registered again
function Test-NsisInstaller([string]$File, [string]$Name) {
  $installCheck = 'nsis installs as SYSTEM'
  $scopeCheck = 'nsis per-machine'
  $before = @(Get-UninstallKeys)
  $code = Invoke-AsSystem $File @('/S')
  $new = @(Get-UninstallKeys | Where-Object { $before -notcontains $_ })
  try {
    if ($code -ne 0) {
      Add-Result 'failed' $installCheck $Name "<file> /S $(Format-ExitCode $code) as SYSTEM"
      return
    }
    Add-Result 'verified' $installCheck $Name "<file> /S exited with code 0 as SYSTEM"
    $locations = @($new | ForEach-Object { "$_ (InstallLocation: $(Get-RegistryValue $_ 'InstallLocation'))" })
    Write-Host "new Uninstall entries: $($locations -join '; ')"
    $machine = @($new | Where-Object { $_ -like '*HKEY_LOCAL_MACHINE*' } | Where-Object {
      $location = Get-RegistryValue $_ 'InstallLocation'
      -not ($location -and ($systemProfiles | Where-Object { $location.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }))
    })
    if ($machine.Count -gt 0) {
      Add-Result 'verified' $scopeCheck $Name "installed for the machine: $(Get-RegistryValue $machine[0] 'InstallLocation')"
    } elseif ($new.Count -gt 0) {
      Add-Result 'failed' $scopeCheck $Name "installed per user, for SYSTEM: $($locations -join '; '). Set nsis.perMachine: true"
    } else {
      Add-Result 'failed' $scopeCheck $Name "no new Uninstall entry in HKEY_LOCAL_MACHINE or for SYSTEM. Set nsis.perMachine: true"
    }
  } finally {
    foreach ($key in $new) { Uninstall-NsisEntry $key }
  }
}

function Invoke-Main {
  $kind = Get-CheckKind $env:CHECK
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Running an installer as SYSTEM needs an elevated session, as a GitHub-hosted Windows runner has'
  }
  $extension = if ($kind -eq 'msi') { '.msi' } else { '.exe' }
  $installers = @(Get-ChildItem -LiteralPath $env:INSTALLERS -File | Where-Object { $_.Extension -eq $extension })
  if ($installers.Count -eq 0) {
    Add-Result 'failed' "$kind installs as SYSTEM" '(artifact)' "no $extension directly in the downloaded artifact"
    return
  }
  foreach ($installer in $installers) {
    Write-Host "::group::$($installer.Name)"
    try {
      if ($kind -eq 'msi') { Test-MsiInstaller $installer.FullName $installer.Name } else { Test-NsisInstaller $installer.FullName $installer.Name }
    } finally {
      Write-Host "::endgroup::"
    }
  }
}

# dot-sourced by test/src/mdmTestWorkflowTest.ts, which tests the functions with the Windows-only ones replaced
if ($MyInvocation.InvocationName -ne '.') {
  Invoke-Main
}
