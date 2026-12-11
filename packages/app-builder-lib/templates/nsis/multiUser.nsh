!include FileFunc.nsh
!include UAC.nsh
!include WordFunc.nsh

!define FOLDERID_UserProgramFiles {5CD7AEE2-2219-4A67-B85D-6C9CE15660CB}
!define KF_FLAG_CREATE 0x00008000

# allow user to define own custom
!define /ifndef INSTALL_REGISTRY_KEY "Software\${APP_GUID}"
!define /ifndef UNINSTALL_REGISTRY_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}"

# current Install Mode ("all" or "CurrentUser")
Var installMode

!ifndef INSTALL_MODE_PER_ALL_USERS
  !ifndef ONE_CLICK
    Var hasPerUserInstallation
    Var hasPerMachineInstallation
  !endif
  Var PerUserInstallationFolder

  !macro setInstallModePerUser
    StrCpy $installMode CurrentUser
    SetShellVarContext current

    # сhecks registry for previous installation path
    ReadRegStr $perUserInstallationFolder HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    # a double quote is invalid in a path: drop the closing quote that an earlier installer kept from a quoted /D= argument
    ${WordReplace} $perUserInstallationFolder '"' "" "+" $perUserInstallationFolder
    ${if} $perUserInstallationFolder != ""
      StrCpy $INSTDIR $perUserInstallationFolder
    ${else}
      StrCpy $0 "$LocalAppData\Programs"

      Push $1
      Push $2
      # UserProgramFiles is the per-user install root and can be a non-default location
      StrCpy $2 0
      System::Call 'SHELL32::SHGetKnownFolderPath(g "${FOLDERID_UserProgramFiles}", i ${KF_FLAG_CREATE}, p 0, *p .r2)i.r1'
      ${If} $1 == 0
        System::Call 'KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p'
      ${endif}
      # SHGetKnownFolderPath may return allocated memory even on failure
      ${If} $2 != 0
        System::Call 'OLE32::CoTaskMemFree(p r2)'
      ${endif}
      Pop $2
      Pop $1

      StrCpy $INSTDIR "$0\${APP_FILENAME}"
    ${endif}

    # allow /D switch to override installation path https://github.com/electron-userland/electron-builder/issues/1551
    !insertmacro GetDParameter $R0
    ${If} $R0 != ""
      StrCpy $INSTDIR $R0
    ${endif}

  !macroend
!endif

!ifdef INSTALL_MODE_PER_ALL_USERS_REQUIRED
  Var perMachineInstallationFolder
  !ifndef BUILD_UNINSTALLER
    !ifdef APP_ARM64
      !ifndef APP_64
        # on Windows on ARM this installer reads the 64-bit registry view (check64BitAndSetRegView), and an installer with only the
        # ia32 app recorded its per-machine installation in the 32-bit one: "1" when setInstallModePerAllUsers found that installation,
        # so installSection.nsh updates it in the 32-bit view as an ia32 installer would
        !define PER_MACHINE_INSTALLATION_32_BIT_VIEW
        Var perMachineInstallationIn32BitView
      !endif
    !endif
  !endif

  !macro setInstallModePerAllUsers
    StrCpy $installMode all
    SetShellVarContext all

    !ifdef BUILD_UNINSTALLER
      !ifndef UNELEVATED_PER_MACHINE_UPDATE
        ${IfNot} ${UAC_IsAdmin}
          ShowWindow $HWNDPARENT ${SW_HIDE}
          !insertmacro UAC_RunElevated
          Quit
        ${endif}
      !endif
    !endif

    # сheck registry for previous installation path
    ReadRegStr $perMachineInstallationFolder HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    !ifdef PER_MACHINE_INSTALLATION_32_BIT_VIEW
      # update an installation in the 32-bit view in its folder, not in the default one below
      StrCpy $perMachineInstallationIn32BitView "0"
      ${if} $perMachineInstallationFolder == ""
      ${andIf} ${IsNativeARM64}
        SetRegView 32
        ReadRegStr $perMachineInstallationFolder HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
        SetRegView 64
        ${if} $perMachineInstallationFolder != ""
          StrCpy $perMachineInstallationIn32BitView "1"
        ${endif}
      ${endif}
    !endif
    # a double quote is invalid in a path: drop the closing quote that an earlier installer kept from a quoted /D= argument
    ${WordReplace} $perMachineInstallationFolder '"' "" "+" $perMachineInstallationFolder
    ${if} $perMachineInstallationFolder != ""
      StrCpy $INSTDIR $perMachineInstallationFolder
    ${else}
      StrCpy $0 "$PROGRAMFILES"
      !ifdef APP_64
        ${if} ${RunningX64}
          StrCpy $0 "$PROGRAMFILES64"
        ${endif}
      !endif
      # on Windows on ARM the installer installs the arm64 app, a 64-bit app too
      !ifdef APP_ARM64
        ${if} ${IsNativeARM64}
          StrCpy $0 "$PROGRAMFILES64"
        ${endif}
      !endif

      !ifdef MENU_FILENAME
        StrCpy $0 "$0\${MENU_FILENAME}"
      !endif

      StrCpy $INSTDIR "$0\${APP_FILENAME}"
    ${endif}

    # allow /D switch to override installation path https://github.com/electron-userland/electron-builder/issues/1551
    !insertmacro GetDParameter $R0
    ${If} $R0 != ""
      StrCpy $INSTDIR $R0
    ${endif}

    !ifdef BUILD_UNINSTALLER
      !ifdef UNELEVATED_PER_MACHINE_UPDATE
        # the probes need $INSTDIR, so elevation is decided here rather than before it is read
        ${IfNot} ${UAC_IsAdmin}
          !insertmacro checkUnelevatedPerMachineUpdate
          ${if} $unelevatedAccess == "1"
            ${LogText} "Per-machine uninstall for an update without elevation (nsis.allowUnelevatedPerMachineUpdate): $INSTDIR and its registration are writable"
          ${else}
            ShowWindow $HWNDPARENT ${SW_HIDE}
            !insertmacro UAC_RunElevated
            # the installer waits for this process: exit with the elevated uninstaller's result
            ${if} $0 = 0
            ${andIf} $1 = 1
              SetErrorLevel $2
            ${endif}
            Quit
          ${endif}
        ${endif}
      !endif
    !endif
  !macroend
!endif

# Custom function to handle /D parameter with spaces
# The /D parameter is special in NSIS - it must be the last parameter and is not quoted: /S /D=C:\Program Files\App
# Use StdUtils.GetAllParameters to get the full command line, then parse /D= manually
# A caller that quotes the whole argument ("/D=C:\Program Files\App", as child_process.spawn does for a path with a space)
# leaves the closing quote in the rest of the command line, so the parsed argument is used for that form
!macro GetDParameter outVar
  Push $R8
  Push $R9
  Push $R7
  Push $R6
  Push $R5

  # Get the complete command line using StdUtils (including /D parameter)
  ${StdUtils.GetAllParameters} $R8 "0"

  # Initialize result
  StrCpy $R9 ""

  # Search for /D= or /d= using a simple loop
  StrLen $R7 $R8
  IntOp $R7 $R7 - 2  # Don't check last 2 characters
  StrCpy $R6 0

  ${Do}
    StrCpy $R5 $R8 3 $R6  # Get 3 characters starting at position $R6
    ${If} $R5 == "/D="
    ${OrIf} $R5 == "/d="
      # the character before /D= tells whether the caller quoted the argument
      StrCpy $R7 ""
      ${If} $R6 > 0
        IntOp $R7 $R6 - 1
        StrCpy $R7 $R8 1 $R7
      ${EndIf}
      ${If} $R7 == '"'
        # quoted: the rest of the command line ends with the closing quote, take the parsed argument instead
        ${StdUtils.GetParameter} $R9 "D" ""
      ${Else}
        # Found /D= or /d=, extract everything after it
        IntOp $R6 $R6 + 3
        StrCpy $R9 $R8 "" $R6
      ${EndIf}
      ${Break}
    ${EndIf}
    IntOp $R6 $R6 + 1
  ${LoopUntil} $R6 > $R7

  StrCpy ${outVar} $R9
  Pop $R5
  Pop $R6
  Pop $R7
  Pop $R9
  Pop $R8
!macroend