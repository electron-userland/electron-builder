!ifndef nsProcess::FindProcess
    !include "nsProcess.nsh"
!endif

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
# the given registry root (if any); expects $R8 to hold the normalized $INSTDIR prefix
# already in the filter (used to skip duplicates)
!macro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER _ROOT_KEY
  Var /GLOBAL processPathFilter${_ROOT_KEY}
  ReadRegStr $R9 ${_ROOT_KEY} "${INSTALL_REGISTRY_KEY}" InstallLocation
  # a registry value may carry a trailing backslash (e.g. written by an installer run with
  # /D=C:\path\), which would defeat the StartsWith prefix built below
  !insertmacro TRIM_TRAILING_BACKSLASHES $R9 $R7
  ${if} $R9 != ""
  ${andIf} $R9 != $R8
    # the term reads the value from the environment variable that SET_PROCESS_PATH_FILTER_VARIABLES sets from this NSIS variable (see
    # CHECK_APP_RUNNING)
    StrCpy $processPathFilter${_ROOT_KEY} $R9
    StrCpy $processPathFilter "$processPathFilter -or ($$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_${_ROOT_KEY} -and $$_.Path.StartsWith($$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_${_ROOT_KEY} + '\', 'CurrentCultureIgnoreCase'))"
  ${endIf}
!macroend

!macro CHECK_APP_RUNNING
  Var /GLOBAL CmdPath
  Var /GLOBAL PowerShellPath
  Var /GLOBAL processPathFilter
  # $CmdPath is for custom scripts (customCheckAppRunning, customInstall, customUnInstall); FIND_PROCESS names cmd.exe by $SYSDIR itself
  StrCpy $CmdPath "$SYSDIR\cmd.exe"
  StrCpy $PowerShellPath "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  !ifndef INSTALL_MODE_PER_ALL_USERS
    # the name of the user of the process token, for the user filter of tasklist and taskkill (FIND_PROCESS and KILL_PROCESS)
    Var /GLOBAL processUserName
    System::Call 'advapi32::GetUserNameW(w .s, *i ${NSIS_MAX_STRLEN})'
    Pop $processUserName
  !endif
  Var /GLOBAL processPathFilterINSTDIR
  Var /GLOBAL processPathFilterINSTALLER_PID
  Push $R8
  Push $R9
  # PowerShell filter matching processes running from the installation directory
  # (trailing backslash so that a sibling directory with the same prefix is not matched).
  # $R8 = $INSTDIR with any trailing backslashes stripped ($INSTDIR can carry one, e.g. from
  # /D=C:\path\ or a registry-restored install location, and the appended separator below
  # would then become a never-matching double backslash).
  # Each directory is kept in an NSIS variable, and reaches PowerShell in an environment variable that SET_PROCESS_PATH_FILTER_VARIABLES
  # sets right before a PowerShell command of FIND_PROCESS or KILL_PROCESS starts: the filter holds only the variable names, so no
  # character of a directory is parsed as PowerShell, and a term matches no process while its variable is not set.
  StrCpy $R8 $INSTDIR
  !insertmacro TRIM_TRAILING_BACKSLASHES $R8 $R9
  StrCpy $processPathFilterINSTDIR $R8
  StrCpy $processPathFilter "($$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTDIR -and $$_.Path.StartsWith($$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTDIR + '\', 'CurrentCultureIgnoreCase'))"
  !ifndef BUILD_UNINSTALLER
    # also match processes running from the previous per-user and per-machine installation directories,
    # because the previous installation is uninstalled during install
    # https://github.com/electron-userland/electron-builder/issues/10022
    Push $R7
    !insertmacro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER HKCU
    !insertmacro APPEND_INSTALL_LOCATION_TO_PROCESS_PATH_FILTER HKLM
    Pop $R7
  !endif
  # The installer or uninstaller is no running app, also when it runs from one of the directories (an uninstaller run in place with _?=,
  # an installer started from the installation directory): the PowerShell commands of FIND_PROCESS and KILL_PROCESS skip its own process,
  # and the installer whose ID ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTALLER_PID holds, which the installer sets for the uninstaller of
  # the installed version it runs (uninstallOldVersion, installUtil.nsh). That ID is read once, and the variables of the filter are removed:
  # FIND_PROCESS and KILL_PROCESS set them only around their PowerShell commands (SET_PROCESS_PATH_FILTER_VARIABLES). No other parent process
  # is skipped: electron-updater starts the installer from the app, which the check finds.
  ReadEnvStr $processPathFilterINSTALLER_PID ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTALLER_PID
  !insertmacro REMOVE_PROCESS_PATH_FILTER_VARIABLES
  Pop $R9
  Pop $R8
  # the check (such as a customCheckAppRunning) starts with the error flag clear, which ReadRegStr and ReadEnvStr above set for a value that
  # does not exist
  ClearErrors
  !ifmacrodef customCheckAppRunning
    !insertmacro customCheckAppRunning
  !else
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  !endif
!macroend

# nsExec ends a command after APP_PROCESS_QUERY_TIMEOUT milliseconds without output. The PowerShell commands of the check write no output
# (KILL_PROCESS writes only error messages, such as the one of a process it cannot end, after which the time starts again), so this is the
# time each of them has. The tasklist command of FIND_PROCESS has the same time without output. Allow slow PowerShell startup, but do not
# wait forever for a process that hangs on exit.
!define /ifndef APP_PROCESS_QUERY_TIMEOUT 120000

# Every PowerShell command below first sets PSModulePath to $PSHOME\Modules, so the cmdlets it uses (Get-CimInstance,
# Get-ExecutionPolicy, Stop-Process) are imported from the modules of the PowerShell that runs it
!macro IS_POWERSHELL_AVAILABLE
  Var /GLOBAL IsPowerShellAvailable ; 0 = available, 1 = not available, 2 = a probe timed out
  # Require a sentinel exit code to ensure PowerShell actually executes the command.
  # Wine's PowerShell stub ignores the command and exits with 0.
  nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$PowerShellPath" -NoProfile -NonInteractive -C "$$env:PSModulePath = $$PSHOME + '\Modules'; if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) { exit 37 } else { exit 1 }"`
  Pop $0  # Return code (37 = command executed successfully)

  ${if} $0 == 37
    # PowerShell is available, check if it's not blocked by policies
    nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$PowerShellPath" -NoProfile -NonInteractive -C "$$env:PSModulePath = $$PSHOME + '\Modules'; if ((Get-ExecutionPolicy -Scope Process) -eq 'Restricted') { exit 1 } else { exit 0 }"`
    Pop $0
  ${elseIf} $0 != "timeout"
    # A non-sentinel exit (even exit 0 from Wine's stub) did not confirm availability.
    # Leave timeout untouched so that either probe selects 2 below.
    StrCpy $0 1
  ${endIf}

  # A timeout (from either probe) selects 2: #10359 reports a PowerShell that hangs. FIND_PROCESS then finds the app by image name through
  # tasklist and runs no PowerShell command, and KILL_PROCESS ends processes only through its path-filtered PowerShell command, never by
  # image name. Every other result that is not 0 (available) selects 1, the tasklist/taskkill fallback, which includes an unexpected result
  # of the execution-policy probe. No result ends the check.
  ${if} $0 == "timeout"
    StrCpy $0 2
  ${elseIf} $0 != 0
    StrCpy $0 1
  ${endIf}

  StrCpy $IsPowerShellAvailable $0
!macroend

# Set right before a PowerShell command of FIND_PROCESS or KILL_PROCESS starts, from the NSIS variables of CHECK_APP_RUNNING, and removed
# right after it (REMOVE_PROCESS_PATH_FILTER_VARIABLES): the environment variables of the process filter, and the process IDs its commands
# skip, the installer's or uninstaller's own and the one of the installer that runs the uninstaller. The other processes the installer or
# uninstaller starts, such as the app, inherit none of them; the uninstaller of the installed version inherits only the process ID of the
# installer, which uninstallOldVersion (installUtil.nsh) sets around it. A FIND_PROCESS or KILL_PROCESS of a custom script matches the
# processes of the same directories as the check. System::Call pops each value from the stack itself, so no character of it is parsed as
# part of the call.
!macro SET_PROCESS_PATH_FILTER_VARIABLES
  Push $processPathFilterINSTDIR
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTDIR", t s)'
  !ifndef BUILD_UNINSTALLER
    Push $processPathFilterHKCU
    System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKCU", t s)'
    Push $processPathFilterHKLM
    System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKLM", t s)'
  !endif
  System::Call 'kernel32::GetCurrentProcessId() i .s'
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_PID", t s)'
  Push $processPathFilterINSTALLER_PID
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTALLER_PID", t s)'
!macroend

!macro REMOVE_PROCESS_PATH_FILTER_VARIABLES
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTDIR", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKCU", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_HKLM", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_PID", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTALLER_PID", p 0)'
!macroend

!macro FIND_PROCESS _FILE _RETURN
  Push $0
  Push $1
  Push $2
  Push $3
  # the image name in $1, read once, before a register or _RETURN is written: a caller can pass one of the registers below, and the same
  # register as both parameters
  StrCpy $1 "${_FILE}"
  ${if} $IsPowerShellAvailable == 0
    # @() makes the matching processes an array: in Windows PowerShell 5.1 a single CimInstance has no Count, so one process would not count
    !insertmacro SET_PROCESS_PATH_FILTER_VARIABLES
    nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$PowerShellPath" -NoProfile -NonInteractive -C "$$env:PSModulePath = $$PSHOME + '\Modules'; try { if (@(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop | ? {$$_.ProcessId -ne $$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_PID -and $$_.ProcessId -ne $$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTALLER_PID -and $$_.Path -and ($processPathFilter)}).Count -gt 0) { exit 0 } else { exit 1 } } catch { exit 3 }"`
    !insertmacro REMOVE_PROCESS_PATH_FILTER_VARIABLES
    # 0: a process of the app runs, 1: none runs. Every other result has neither found the app nor ruled it out, and counts as 3, a query
    # whose Get-CimInstance call failed (the catch of the query): a timeout, "error" (PowerShell did not start) and any other exit code, such
    # as 0xC0000142 when PowerShell crashes at startup. No result of the query ends the check.
    Pop $0
    ${if} $0 != 0
    ${andIf} $0 != 1
      StrCpy $0 3
    ${endIf}
  ${endIf}
  # tasklist finds the app by its image name when IS_POWERSHELL_AVAILABLE found no PowerShell or a probe timed out (no PowerShell command
  # runs then), and after a query that failed (without the query, $0 holds the value of the caller and the first condition holds). tasklist
  # queries WMI as well: a tasklist that cannot list processes (such as when the WMI service is disabled) writes no row of the file, so the
  # app counts as not running, as it does when tasklist times out or does not start. FIND_PROCESS leaves $IsPowerShellAvailable as it is:
  # KILL_PROCESS runs the path-filtered PowerShell command also after a query that failed and after a probe that timed out, which ends
  # nothing where Get-CimInstance keeps failing or PowerShell keeps hanging (an app that tasklist finds and that keeps running reaches the
  # Retry/Cancel dialog of the force/retry loop), and runs taskkill only when IS_POWERSHELL_AVAILABLE found no PowerShell or has not run.
  ${if} $IsPowerShellAvailable != 0
  ${orIf} $0 == 3
    # tasklist puts the image name of its filter unescaped into a WQL string in single quotes, which a single quote in the name would end:
    # $2 is the image name with each single quote written \', as WQL escapes it (a file name holds no other character that WQL escapes).
    # The loop counts the offset $3 down from the length of the name: StrCmp compares as Windows sorts, which ignores characters such as
    # the soft hyphen, so a loop that ends on an empty character could end before the end of the name.
    StrCpy $2 ""
    StrLen $3 $1
    ${DoWhile} $3 > 0
      IntOp $3 $3 - 1
      StrCpy $0 $1 1 $3
      ${if} $0 == "'"
        StrCpy $0 "\'"
      ${endIf}
      StrCpy $2 "$0$2"
    ${Loop}
    # tasklist by its absolute path, which lists the processes of the file as CSV rows; /OEM: tasklist writes its output to a pipe in the
    # OEM code page.
    # cmd.exe starts tasklist with the standard handles nsExec gives it, the pipe nsExec reads: nsExec passes the program it starts the
    # C runtime handle table in the startup information of the installer, which node fills for every program it starts (electron-updater
    # starts the installer of an update), and tasklist started by nsExec directly writes its rows to the handles in that table.
    # The names reach cmd.exe in environment variables, set from registers right before it starts and removed right after: cmd.exe expands
    # each variable once, inside the double quotes of a filter, which neither a file name nor a user name can end, so it parses no character
    # of either name. /D: no AutoRun command of the registry; /V:OFF: no delayed expansion of a ! in a name, which the registry can turn on.
    System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_TASKLIST_FILTER_IMAGENAME", t r2)'
    !ifdef INSTALL_MODE_PER_ALL_USERS
      nsExec::ExecToStack /OEM /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$SYSDIR\cmd.exe" /D /V:OFF /S /C ""$SYSDIR\tasklist.exe" /FI "IMAGENAME eq %ELECTRON_BUILDER_TASKLIST_FILTER_IMAGENAME%" /FO CSV /NH"`
    !else
      # processes of the user of the process token
      StrCpy $3 $processUserName
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_TASKLIST_FILTER_USERNAME", t r3)'
      nsExec::ExecToStack /OEM /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$SYSDIR\cmd.exe" /D /V:OFF /S /C ""$SYSDIR\tasklist.exe" /FI "USERNAME eq %ELECTRON_BUILDER_TASKLIST_FILTER_USERNAME%" /FI "IMAGENAME eq %ELECTRON_BUILDER_TASKLIST_FILTER_IMAGENAME%" /FO CSV /NH"`
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_TASKLIST_FILTER_USERNAME", p 0)'
    !endif
    System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_BUILDER_TASKLIST_FILTER_IMAGENAME", p 0)'
    # the exit code (0 whether or not a process matches), "timeout" or "error" (cmd.exe did not start), then the output, cut at
    # NSIS_MAX_STRLEN characters. A tasklist that times out or does not start counts as one that cannot list processes: none of its output
    # is read, also not a row it wrote before it timed out.
    Pop $3
    Pop $0
    ${if} $3 == "timeout"
    ${orIf} $3 == "error"
      StrCpy $0 ""
    ${endIf}
    # The file runs when a line of the output starts with a double quote, as each row of a process does. The IMAGENAME filter matches the
    # whole image name, ignoring case (its only wildcard, a trailing *, is no character of a file name), so each row is a process of the
    # file, and the name in a row is not compared, as tasklist writes each character of the name that the OEM code page cannot hold as ?.
    # The INFO line tasklist writes in the language of Windows when no process matches starts with another character. cmd.exe started in a
    # UNC current directory (such as an installer started from a network share) writes that directory on a line of its own, then lines
    # that say it runs in the Windows directory, before the output of tasklist. German Windows writes the directory in double quotes, so a
    # line that starts with a double quote and two backslashes is no row: an image name holds no backslash. Each line is checked; the first
    # row follows at most these lines, well inside NSIS_MAX_STRLEN, so a cut output holds it.
    # $1 is the length of the output (the image name is not read again), $2 the offset of the next character, $3 the character before it:
    # the output starts a line. The loop counts the offset up to the length: as for the escape loop, StrCmp takes a character such as the
    # soft hyphen for an empty one, so a loop that ends on an empty character could end before a row.
    StrLen $1 $0
    StrCpy $2 0
    StrCpy $3 "$\n"
    ${DoWhile} $2 < $1
      ${if} $3 == "$\n"
        # the first character of the line
        StrCpy $3 $0 1 $2
        ${if} $3 == `"`
          # a row, unless the line is the UNC directory of cmd.exe
          StrCpy $3 $0 3 $2
          ${if} $3 != `"\\`
            ${Break}
          ${endIf}
        ${endIf}
      ${endIf}
      StrCpy $3 $0 1 $2
      IntOp $2 $2 + 1
    ${Loop}
    # $2 is the offset of the row when the loop found one, the length of the output at its end
    ${if} $2 < $1
      StrCpy $0 0
    ${else}
      StrCpy $0 1
    ${endIf}
  ${endIf}
  # the registers of the caller, then the result in _RETURN, which can be one of them
  Pop $3
  Pop $2
  Pop $1
  Exch $0
  Pop ${_RETURN}
!macroend

!macro KILL_PROCESS _FILE _FORCE
  Push $0
  Push $1
  # The parameters are read before a register is written, as a caller can pass one of the registers below: the image name into $1, and
  # _FORCE through the stack into $0
  Push "${_FORCE}"
  StrCpy $1 "${_FILE}"
  Pop $0
  ${if} $0 == 1
    ${if} $IsPowerShellAvailable == 0
    ${orIf} $IsPowerShellAvailable == 2
      StrCpy $0 "-Force"
    ${else}
      StrCpy $0 "/F"
    ${endIf}
  ${else}
    StrCpy $0 ""
  ${endIf}

  # the path-filtered PowerShell command where IS_POWERSHELL_AVAILABLE found PowerShell, and also where a probe timed out (2)
  ${if} $IsPowerShellAvailable == 0
  ${orIf} $IsPowerShellAvailable == 2
    !insertmacro SET_PROCESS_PATH_FILTER_VARIABLES
    nsExec::Exec /TIMEOUT=${APP_PROCESS_QUERY_TIMEOUT} `"$PowerShellPath" -NoProfile -NonInteractive -C "$$env:PSModulePath = $$PSHOME + '\Modules'; Get-CimInstance -ClassName Win32_Process | ? {$$_.ProcessId -ne $$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_PID -and $$_.ProcessId -ne $$env:ELECTRON_BUILDER_PROCESS_PATH_FILTER_INSTALLER_PID -and $$_.Path -and ($processPathFilter)} | % { Stop-Process -Id $$_.ProcessId $0 }"`
    !insertmacro REMOVE_PROCESS_PATH_FILTER_VARIABLES
    # the exit code of the command, "timeout" or "error" (PowerShell did not start), none of which ends the check: the FIND_PROCESS that
    # follows each KILL_PROCESS in the check finds an app that keeps running (after a Stop-Process race, an access error, or a command that
    # timed out or did not start), which leads to the force/retry loop.
    Pop $1
  ${else}
    # Never widen a path-filtered operation to a name-based kill after a failure: taskkill, which ends processes by image name, runs only
    # when IS_POWERSHELL_AVAILABLE found no PowerShell (1) or has not run in this process, never after a probe that timed out (2) and never
    # after a PowerShell command that timed out or failed.
    # taskkill by absolute path: a bare name is looked up in the installer's directory and the current directory first
    !ifdef INSTALL_MODE_PER_ALL_USERS
      nsExec::Exec `"$SYSDIR\taskkill.exe" $0 /IM "$1" /FI "PID ne $pid"`
    !else
      nsExec::Exec `"$SYSDIR\taskkill.exe" $0 /IM "$1" /FI "PID ne $pid" /FI "USERNAME eq $processUserName"`
    !endif
    # the exit code of the command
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
