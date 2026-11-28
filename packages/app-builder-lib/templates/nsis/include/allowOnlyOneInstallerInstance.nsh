!ifndef nsProcess::FindProcess
    !include "nsProcess.nsh"
!endif

!include "WordFunc.nsh"

!ifmacrondef customCheckAppRunning
  !include "getProcessInfo.nsh"
  Var pid
!endif

# http://nsis.sourceforge.net/Allow_only_one_installer_instance
!macro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
  BringToFront
  !define /ifndef SYSTYPE_PTR p ; NSIS v3.0+
  System::Call 'kernel32::CreateMutex(${SYSTYPE_PTR}0, i1, t"${APP_GUID}")?e'
  Pop $0
  IntCmpU $0 183 0 launch launch ; ERROR_ALREADY_EXISTS
    StrLen $0 "$(^SetupCaption)"
    IntOp $0 $0 + 1 ; GetWindowText count includes \0
    StrCpy $1 "" ; Start FindWindow with NULL
    loop:
      FindWindow $1 "#32770" "" "" $1
      StrCmp 0 $1 notfound
      System::Call 'user32::GetWindowText(${SYSTYPE_PTR}r1, t.r2, ir0)'
      StrCmp $2 "$(^SetupCaption)" 0 loop
      SendMessage $1 0x112 0xF120 0 /TIMEOUT=2000 ; WM_SYSCOMMAND:SC_RESTORE to restore the window if it is minimized
      System::Call "user32::SetForegroundWindow(${SYSTYPE_PTR}r1)"
    notfound:
      Abort
  launch:
!macroend

# strips trailing backslashes from the path in register _VAR (_TEMP is scratch), so that the
# single separator the caller appends cannot become a double backslash that never matches
!macro TRIM_TRAILING_BACKSLASHES _VAR _TEMP
  ${Do}
    StrCpy ${_TEMP} ${_VAR} 1 -1
    ${if} ${_TEMP} != "\"
      ${Break}
    ${endIf}
    StrCpy ${_VAR} ${_VAR} -1
  ${Loop}
!macroend

# appends "-or <path>.StartsWith(...)" to $processPathFilter for the InstallLocation stored in
# the given registry root (if any); expects $R8 to hold the escaped, normalized $INSTDIR prefix
# already in the filter (used to skip duplicates)
!macro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER _ROOT_KEY
  ReadRegStr $R9 ${_ROOT_KEY} "${INSTALL_REGISTRY_KEY}" InstallLocation
  # a registry value may carry a trailing backslash (e.g. written by an installer run with
  # /D=C:\path\), which would defeat the StartsWith prefix built below
  !insertmacro TRIM_TRAILING_BACKSLASHES $R9 $R7
  # $R7 = $R9 with all double quotes removed; a double quote is invalid in a Windows path
  # and would break out of the double-quoted PowerShell -Command argument built in
  # FIND_PROCESS/KILL_PROCESS, so any value containing one is skipped below
  ${WordReplace} $R9 '"' "" "+" $R7
  ${if} $R9 != ""
  ${andIf} $R9 == $R7
    # escape single quotes for the single-quoted PowerShell string literal, so a quote in the
    # registry value can neither break the expression nor inject PowerShell into the
    # (possibly elevated) installer
    ${WordReplace} $R9 "'" "''" "+" $R7
    ${if} $R7 != $R8
      StrCpy $processPathFilter "$processPathFilter -or $$_.Path.StartsWith('$R7\', 'CurrentCultureIgnoreCase')"
    ${endIf}
  ${endIf}
!macroend

!macro CHECK_APP_RUNNING
  Var /GLOBAL CmdPath
  Var /GLOBAL PowerShellPath
  Var /GLOBAL processPathFilter
  StrCpy $CmdPath "$SYSDIR\cmd.exe"
  StrCpy $PowerShellPath "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  Push $R8
  Push $R9
  # PowerShell filter matching processes running from the installation directory
  # (trailing backslash so that a sibling directory with the same prefix is not matched).
  # $R8 = $INSTDIR with any trailing backslashes stripped ($INSTDIR can carry one, e.g. from
  # /D=C:\path\ or a registry-restored install location, and the appended separator below
  # would then become a never-matching double backslash) and with single quotes escaped ('')
  # for the single-quoted PowerShell string literal, so a quote in the path can neither break
  # the expression nor inject PowerShell; a double quote needs no handling here because it is
  # invalid in a Windows path and NSIS never lets $INSTDIR contain one
  StrCpy $R8 $INSTDIR
  !insertmacro TRIM_TRAILING_BACKSLASHES $R8 $R9
  ${WordReplace} $R8 "'" "''" "+" $R8
  StrCpy $processPathFilter "$$_.Path.StartsWith('$R8\', 'CurrentCultureIgnoreCase')"
  !ifndef BUILD_UNINSTALLER
    # also match processes running from the previous per-user and per-machine installation directories,
    # because the previous installation is uninstalled during install
    # https://github.com/electron-userland/electron-builder/issues/10022
    Push $R7
    !insertmacro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER HKCU
    !insertmacro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER HKLM
    Pop $R7
  !endif
  Pop $R9
  Pop $R8
  !ifmacrodef customCheckAppRunning
    !insertmacro customCheckAppRunning
  !else
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  !endif
!macroend

# nsExec's timeout is an inactivity timeout, not a wall-clock deadline. Allow slow
# PowerShell startup, but do not wait forever for a process that hangs on exit.
!define /ifndef APP_PROCESS_QUERY_TIMEOUT 30000

# Never widen a path-filtered operation to a name-based kill after a failure.
!macro ABORT_PROCESS_CHECK
  MessageBox MB_OK|MB_ICONEXCLAMATION "$(appProcessCheckFailed)" /SD IDOK
  SetErrorLevel 2
  Quit
!macroend

!macro IS_POWERSHELL_AVAILABLE
  Var /GLOBAL IsPowerShellAvailable ; 0 = available, 1 = not available
  # Require a sentinel exit code to ensure PowerShell actually executes the command.
  # Wine's PowerShell stub ignores the command and exits with 0.
  nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$PowerShellPath" -NoProfile -NonInteractive -C "if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) { exit 37 } else { exit 1 }"`
  Pop $0  # Return code (37 = command executed successfully)

  ${if} $0 == 37
    # PowerShell is available, check if it's not blocked by policies
    nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$PowerShellPath" -NoProfile -NonInteractive -C "if ((Get-ExecutionPolicy -Scope Process) -eq 'Restricted') { exit 1 } else { exit 0 }"`
    Pop $0
  ${elseIf} $0 != "timeout"
    # A non-sentinel exit (even exit 0 from Wine's stub) did not confirm availability.
    # Leave timeout untouched so either probe can trigger the abort below.
    StrCpy $0 1
  ${endIf}

  # Only a timeout (from either probe) aborts: #10359 reports a PowerShell that hangs.
  # Every other result that is not 0 (available) selects the tasklist fallback, which
  # includes an unexpected result of the execution-policy probe.
  ${if} $0 == "timeout"
    !insertmacro ABORT_PROCESS_CHECK
  ${endIf}
  ${if} $0 != 0
    StrCpy $0 1
  ${endIf}

  StrCpy $IsPowerShellAvailable $0
!macroend

!macro FIND_PROCESS _FILE _RETURN
  ${if} $IsPowerShellAvailable == 0
    nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$PowerShellPath" -NoProfile -NonInteractive -C "try { if (@(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop | ? {$$_.Path -and ($processPathFilter)}).Count -gt 0) { exit 0 } else { exit 1 } } catch { exit 3 }"`
    Pop ${_RETURN}
    ${if} ${_RETURN} != 0
    ${andIf} ${_RETURN} != 1
      # Neither absence nor a broader termination scope has been established.
      !insertmacro ABORT_PROCESS_CHECK
    ${endIf}
  ${endIf}
  ${if} $IsPowerShellAvailable != 0
    !ifdef INSTALL_MODE_PER_ALL_USERS
      # exact match via findstr anchored to the start of each CSV line. tasklist by absolute path: cmd.exe would look for a bare name in
      # the current directory first. /S: cmd.exe removes only the outer quotes, so the quoted program paths stay intact
      nsExec::Exec `"$CmdPath" /S /C ""$SYSDIR\tasklist.exe" /FI "IMAGENAME eq ${_FILE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${_FILE}\"""`
      Pop ${_RETURN}
    !else
      # find process owned by current user — anchored exact match
      nsExec::Exec `"$CmdPath" /S /C ""$SYSDIR\tasklist.exe" /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${_FILE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${_FILE}\"""`
      Pop ${_RETURN}
    !endif
  ${endIf}
!macroend

!macro KILL_PROCESS _FILE _FORCE
  Push $0
  Push $1
  StrCpy $0 ""
  ${if} ${_FORCE} == 1
    StrCpy $0 "-Force"
  ${endIf}

  ${if} $IsPowerShellAvailable == 0
    nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and ($processPathFilter)} | % { Stop-Process -Id $$_.ProcessId $0 }"`
    Pop $1
    # Numeric exits can be Stop-Process races or access errors. Let FIND and the
    # existing force/retry loop decide whether the app is still running.
    ${if} $1 == "timeout"
    ${orIf} $1 == "error"
      Pop $1
      Pop $0
      !insertmacro ABORT_PROCESS_CHECK
    ${endIf}
  ${endIf}
  ${if} $IsPowerShellAvailable != 0
    # PowerShell was unavailable from the outset; preserve the existing fallback.
    StrCpy $0 ""
    ${if} ${_FORCE} == 1
      StrCpy $0 "/F"
    ${endIf}
    !ifdef INSTALL_MODE_PER_ALL_USERS
      nsExec::Exec `"$SYSDIR\taskkill.exe" $0 /IM "${_FILE}" /FI "PID ne $pid"`
    !else
      nsExec::Exec `"$CmdPath" /S /C ""$SYSDIR\taskkill.exe" $0 /IM "${_FILE}" /FI "PID ne $pid" /FI "USERNAME eq %USERNAME%""`
    !endif
    Pop $1
  ${endIf}
  Pop $1
  Pop $0
!macroend

!macro _CHECK_APP_RUNNING
  !insertmacro _CHECK_APP_RUNNING_BODY ""
!macroend

# nsis-web: prepareWebPackage can download the app package (and wait on its retry prompt) after CHECK_APP_RUNNING, so the app may have
# been started again by then. installSection.nsh checks again right before the installed version is uninstalled (its uninstaller closes
# the app without asking), with the same prompt: Cancel aborts with exit code 2, OK closes the app. An update (--updated) is not checked
# again (the app is closed without asking, as before), and neither is a custom customCheckAppRunning, which may not be inserted twice.
!macro CHECK_APP_RUNNING_AGAIN
  !ifmacrondef customCheckAppRunning
    ${ifNot} ${isUpdated}
      !insertmacro _CHECK_APP_RUNNING_BODY "_again"
    ${endIf}
  !endif
!macroend

# LABEL_SUFFIX keeps the labels unique when the check is inserted a second time in the same section (CHECK_APP_RUNNING_AGAIN)
!macro _CHECK_APP_RUNNING_BODY LABEL_SUFFIX
  ${GetProcessInfo} 0 $pid $1 $2 $3 $4
  ${if} $3 != "${APP_EXECUTABLE_FILENAME}"
    ${if} ${isUpdated}
      # allow app to exit without explicit kill
      Sleep 300
    ${endIf}

    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
    ${if} $R0 == 0
      ${if} ${isUpdated}
        # allow app to exit without explicit kill
        Sleep 1000
        Goto doStopProcess${LABEL_SUFFIX}
      ${endIf}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK doStopProcess${LABEL_SUFFIX}
      SetErrorLevel 2
      Quit

      doStopProcess${LABEL_SUFFIX}:

      DetailPrint "$(appClosing)"

      !insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}" 0
      # to ensure that files are not "in-use"
      Sleep 300

      # Retry counter
      StrCpy $R1 0

      loop${LABEL_SUFFIX}:
        IntOp $R1 $R1 + 1

        !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
        ${if} $R0 == 0
          # wait to give a chance to exit gracefully
          Sleep 1000
          !insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}" 1 # 1 = force kill
          !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
          ${if} $R0 == 0
            DetailPrint `Waiting for "${PRODUCT_NAME}" to close.`
            Sleep 2000
          ${else}
            Goto not_running${LABEL_SUFFIX}
          ${endIf}
        ${else}
          Goto not_running${LABEL_SUFFIX}
        ${endIf}

        # App likely running with elevated permissions.
        # Ask user to close it manually
        ${if} $R1 > 1
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY loop${LABEL_SUFFIX}
          SetErrorLevel 2
          Quit
        ${else}
          Goto loop${LABEL_SUFFIX}
        ${endIf}
      not_running${LABEL_SUFFIX}:
    ${endIf}
  ${endIf}
!macroend
