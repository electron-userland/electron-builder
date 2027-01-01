Var newStartMenuLink
Var oldStartMenuLink
Var newDesktopLink
Var oldDesktopLink
Var oldShortcutName
Var oldMenuDirectory

!include "common.nsh"
!include "MUI2.nsh"
!include "multiUser.nsh"
!include "allowOnlyOneInstallerInstance.nsh"

!ifdef BUILD_UNINSTALLER
  !ifmacrodef customUnInstallSection
    !define MUI_COMPONENTSPAGE_NODESC
    !insertmacro MUI_UNPAGE_COMPONENTS
  !endif
!endif

!ifdef INSTALL_MODE_PER_ALL_USERS
  !ifdef BUILD_UNINSTALLER
    RequestExecutionLevel user
  !else
    RequestExecutionLevel admin
  !endif
!else
  RequestExecutionLevel user
!endif

!ifdef BUILD_UNINSTALLER
  SilentInstall silent
!else
  Var appExe
  Var launchLink
!endif

!ifdef ONE_CLICK
  !include "oneClick.nsh"
!else
  !include "assistedInstaller.nsh"
!endif

!insertmacro addLangs

!ifmacrodef customHeader
  !insertmacro customHeader
!endif

Function .onInit
  Call setInstallSectionSpaceRequired

  SetOutPath $INSTDIR

  !ifmacrodef preInit
    !insertmacro preInit
  !endif

  !ifdef DISPLAY_LANG_SELECTOR
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !ifdef BUILD_UNINSTALLER
    WriteUninstaller "${UNINSTALLER_OUT_FILE}"
    !insertmacro quitSuccess
  !else
    !insertmacro check64BitAndSetRegView

    !ifdef ONE_CLICK
      !insertmacro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
    !else
      ${IfNot} ${UAC_IsInnerInstance}
        !insertmacro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
      ${EndIf}
    !endif

    !insertmacro initMultiUser

    !ifmacrodef customInit
      !insertmacro customInit
    !endif

    !ifmacrodef addLicenseFiles
      InitPluginsDir
      !insertmacro addLicenseFiles
    !endif
  !endif
FunctionEnd

!ifndef BUILD_UNINSTALLER
  !include "installUtil.nsh"
!endif

Section "install" INSTALL_SECTION_ID
  !ifndef BUILD_UNINSTALLER
    # If we're running a silent upgrade of a per-machine installation, elevate so extracting the new app will succeed.
    # For a non-silent install, the elevation will be triggered when the install mode is selected in the UI,
    # but that won't be executed when silent.
    !ifndef INSTALL_MODE_PER_ALL_USERS
      !ifndef ONE_CLICK
          !macro elevateSilentPerMachineUpdate
            ShowWindow $HWNDPARENT ${SW_HIDE}
            !insertmacro UAC_RunElevated
            ${Switch} $0
              ${Case} 0
                ${Break}
              ${Case} 1223 ;user aborted
                SetErrorLevel 1223 # ERROR_CANCELLED, a documented exit code; the UAC plugin sets it too
                ${Break}
              ${Default}
                MessageBox mb_IconStop|mb_TopMost|mb_SetForeground "Unable to elevate, error $0" /SD IDOK
                ${Break}
            ${EndSwitch}
            Quit
          !macroend

          # The elevated instance of a silent run was started by one of the two blocks below, to install per-machine. It gets the same
          # command line and ran initMultiUser again, as the account that approved the elevation: when that is another account with
          # an installation only for itself, initMultiUser selected the per-user mode.
          ${if} ${Silent}
          ${andIf} ${UAC_IsInnerInstance}
            !insertmacro setInstallModePerAllUsers
          ${endIf}

          ${if} $hasPerMachineInstallation == "1" # set in onInit by initMultiUser
          ${andIf} ${Silent}
            ${ifNot} ${UAC_IsAdmin}
              !ifdef UNELEVATED_PER_MACHINE_UPDATE
                !insertmacro checkUnelevatedPerMachineUpdate
                ${if} $unelevatedAccess == "1"
                  ${LogText} "Per-machine update without elevation (nsis.allowUnelevatedPerMachineUpdate): $INSTDIR and its registration are writable"
                ${else}
                  !insertmacro elevateSilentPerMachineUpdate
                ${endif}
              !else
                !insertmacro elevateSilentPerMachineUpdate
              !endif
            ${else}
              !insertmacro setInstallModePerAllUsers
            ${endIf}
          ${endIf}

          # A silent install can be in the per-machine mode without $hasPerMachineInstallation too: initMultiUser selects it for
          # nsis.selectPerMachineByDefault when there is no installation to update (or, for an arm64 installer without the x64 app, only
          # one in the 32-bit registry view, which initMultiUser doesn't read), and a customInit macro can select it. Elevate as for the
          # update above, instead of installing into Program Files and HKLM without the rights to.
          ${if} $hasPerMachineInstallation != "1"
          ${andIf} $installMode == "all"
          ${andIf} ${Silent}
          ${andIfNot} ${UAC_IsAdmin}
            !ifdef MULTIUSER_INSTALLMODE_ALLOW_ELEVATION
              !insertmacro elevateSilentPerMachineUpdate
            !else
              # nsis.allowElevation is false: don't ask for elevation, the installer has to be started with administrator rights
              SetErrorLevel 740 # ERROR_ELEVATION_REQUIRED
              Quit
            !endif
          ${endIf}
      !endif
    !endif
    !include "installSection.nsh"
  !endif
SectionEnd

Function setInstallSectionSpaceRequired
  !insertmacro setSpaceRequired ${INSTALL_SECTION_ID}
FunctionEnd

!ifdef BUILD_UNINSTALLER
  !include "uninstaller.nsh"
!endif