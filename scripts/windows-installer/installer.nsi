; Agent PokePets Windows installer. Built by scripts/lib/win-installer.mjs, which passes:
;   VERSION, VI_VERSION, ARCH (x64|arm64), PAYLOAD_ZIP, PAYLOAD_SHA256, ESTIMATED_KB, OUTFILE,
;   ICON, SCRIPTS (this folder), INSTALL_PS1 (scripts/install-win.ps1)
;
; Per-user and without administrator rights. The payload is the release's portable ZIP, embedded
; byte for byte; setup.ps1 checks it against PAYLOAD_SHA256, unpacks it and hands it to
; install-win.ps1 -From, the same install step the in-app updater uses (staged copy, verified,
; previous build kept, rolled back on failure, Start Menu shortcut). So the installed app always
; lands in %LOCALAPPDATA%\Programs\Agent PokePets, where in-app updates work.
;
; The uninstaller lives beside the app folder, not in it, because every update replaces that folder.
; It removes the app, our shortcuts and startup entries, and never the user's data.

Unicode true
ManifestDPIAware true
ManifestSupportedOS Win10
RequestExecutionLevel user
; Not solid, and the ZIP and scripts stored uncompressed: the build then checks that the installer
; holds exactly those bytes.
SetCompressor lzma

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!include "x64.nsh"

!define APP_NAME "Agent PokePets"
!define APP_EXE "Agent PokePets.exe"
!define DESKTOP_FLAG "--create-desktop-shortcut"
!define APP_DIR "$LOCALAPPDATA\Programs\Agent PokePets"
!define UNINST_DIR "$LOCALAPPDATA\Programs\Agent PokePets Uninstaller"
!define UNINST_EXE "Uninstall Agent PokePets.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Agent PokePets"
!define EXIT_APP_OPEN 2

Name "${APP_NAME}"
Caption "${APP_NAME} ${VERSION} Setup"
OutFile "${OUTFILE}"
InstallDir "${APP_DIR}"
BrandingText "${APP_NAME} ${VERSION} (${ARCH})"
ShowInstDetails hide
ShowUninstDetails hide

VIProductVersion "${VI_VERSION}"
VIFileVersion "${VI_VERSION}"
VIAddVersionKey /LANG=0 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=0 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=0 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=0 "FileDescription" "${APP_NAME} Setup (${ARCH})"
VIAddVersionKey /LANG=0 "CompanyName" "${APP_NAME}"
VIAddVersionKey /LANG=0 "LegalCopyright" "${APP_NAME}"

Var PowerShell

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING

!define MUI_WELCOMEPAGE_TITLE "Install ${APP_NAME} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "${APP_NAME} puts a Pokémon on your desktop that shows when your coding agents are working, need you, or are done.$\r$\n$\r$\nIt installs for your Windows account only and doesn't need administrator rights. It goes into %LOCALAPPDATA%\Programs\Agent PokePets, where it can update itself.$\r$\n$\r$\nIf ${APP_NAME} is already installed, this replaces it. Your Pokémon and settings stay."
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES

!define MUI_FINISHPAGE_TITLE "${APP_NAME} is installed"
!define MUI_FINISHPAGE_TEXT "Open it any time from the Start menu.$\r$\n$\r$\nA desktop shortcut, if you want one, is added when ${APP_NAME} opens."
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open ${APP_NAME} now"
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchApp
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "Add a desktop shortcut"
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION DesktopShortcutViaLaunch
!define MUI_PAGE_CUSTOMFUNCTION_SHOW FinishShow
!insertmacro MUI_PAGE_FINISH

!define MUI_UNCONFIRMPAGE_TEXT_TOP "This removes ${APP_NAME}, its Start menu and desktop shortcuts, and the earlier version kept for rollback.$\r$\n$\r$\nYour Pokémon, settings and agent hooks stay in your user profile, so reinstalling picks up where you left off. To remove the agent hooks too, cancel and use Settings → Hooks in the app first."
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; 64-bit PowerShell from this 32-bit installer, so it can see the app's process and real paths.
!macro FIND_POWERSHELL
  StrCpy $PowerShell "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${IfNot} ${FileExists} "$PowerShell"
    StrCpy $PowerShell "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
!macroend

Function .onInit
  ; An Electron-based terminal may set this; the app opened at the end would then run as Node.
  System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)'
  System::Call 'kernel32::CreateMutex(p 0, i 0, t "AgentPokePetsSetup") p .r0 ?e'
  Pop $1
  ${If} $1 = 183
    MessageBox MB_ICONINFORMATION|MB_OK "${APP_NAME} Setup is already running." /SD IDOK
    Quit
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP|MB_OK "${APP_NAME} needs Windows 10 or 11." /SD IDOK
    Quit
  ${EndIf}
  !if "${ARCH}" == "arm64"
    ${IfNot} ${IsNativeARM64}
      MessageBox MB_ICONSTOP|MB_OK "This installer is for Windows on Arm. Download the x64 installer for this PC instead." /SD IDOK
      Quit
    ${EndIf}
  !else
    ${If} ${IsNativeARM64}
      MessageBox MB_ICONQUESTION|MB_YESNO|MB_DEFBUTTON2 "This PC runs Windows on Arm. The ARM64 installer runs natively; this x64 version runs under emulation.$\r$\n$\r$\nInstall the x64 version anyway?" /SD IDYES IDYES +2
      Quit
    ${ElseIfNot} ${IsNativeAMD64}
      MessageBox MB_ICONSTOP|MB_OK "${APP_NAME} needs 64-bit Windows." /SD IDOK
      Quit
    ${EndIf}
  !endif
FunctionEnd

Section "Install"
  SetDetailsPrint both
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  SetCompress off
  File "/oname=app.zip" "${PAYLOAD_ZIP}"
  File "/oname=install-win.ps1" "${INSTALL_PS1}"
  File "/oname=setup.ps1" "${SCRIPTS}/setup.ps1"
  SetCompress auto
  !insertmacro FIND_POWERSHELL

  retry:
  DetailPrint "Installing ${APP_NAME} ${VERSION} (${ARCH}) into $INSTDIR"
  nsExec::ExecToLog '"$PowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\setup.ps1" -Zip "$PLUGINSDIR\app.zip" -Sha256 ${PAYLOAD_SHA256} -Installer "$PLUGINSDIR\install-win.ps1"'
  Pop $0
  ${If} $0 == ${EXIT_APP_OPEN}
    MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "${APP_NAME} is open. Quit it from its Poké Ball icon in the taskbar's notification area, then click Retry." /SD IDCANCEL IDRETRY retry
    SetDetailsView show
    DetailPrint "${APP_NAME} is still open, so nothing was changed."
    Abort
  ${ElseIf} $0 != 0
    SetDetailsView show
    MessageBox MB_ICONSTOP|MB_OK "${APP_NAME} couldn't be installed. The details list says why." /SD IDOK
    Abort
  ${EndIf}

  ; Apps & features entry and the uninstaller, only once the app is in place.
  CreateDirectory "${UNINST_DIR}"
  WriteUninstaller "${UNINST_DIR}\${UNINST_EXE}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"${UNINST_DIR}\${UNINST_EXE}"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"${UNINST_DIR}\${UNINST_EXE}" /S'
  WriteRegStr HKCU "${UNINST_KEY}" "URLInfoAbout" "https://github.com/Rezova-Resumes/agent-pokepets"
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" ${ESTIMATED_KB}
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
  DetailPrint "Installed ${APP_NAME} ${VERSION}."
SectionEnd

; The desktop shortcut needs the app open, so it can only be chosen together with opening it.
Function FinishShow
  ${NSD_OnClick} $mui.FinishPage.Run FinishRunClicked
FunctionEnd

Function FinishRunClicked
  Pop $0
  ${NSD_GetState} $mui.FinishPage.Run $0
  ${If} $0 == ${BST_CHECKED}
    EnableWindow $mui.FinishPage.ShowReadme 1
  ${Else}
    ${NSD_Uncheck} $mui.FinishPage.ShowReadme
    EnableWindow $mui.FinishPage.ShowReadme 0
  ${EndIf}
FunctionEnd

; The app creates the desktop shortcut itself when it starts with --create-desktop-shortcut
; (src/main/windows-shortcuts.js), and then keeps it pointing at itself across updates.
Function LaunchApp
  SetOutPath "$INSTDIR"
  ${NSD_GetState} $mui.FinishPage.ShowReadme $0
  ${If} $0 == ${BST_CHECKED}
    Exec '"$INSTDIR\${APP_EXE}" ${DESKTOP_FLAG}'
  ${Else}
    Exec '"$INSTDIR\${APP_EXE}"'
  ${EndIf}
FunctionEnd

; Handled by LaunchApp, which runs first and reads this checkbox.
Function DesktopShortcutViaLaunch
FunctionEnd

Function un.onInit
  StrCpy $INSTDIR "${APP_DIR}"
FunctionEnd

Section "Uninstall"
  SetDetailsPrint both
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "/oname=uninstall.ps1" "${SCRIPTS}/uninstall.ps1"
  !insertmacro FIND_POWERSHELL

  retry:
  nsExec::ExecToLog '"$PowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\uninstall.ps1"'
  Pop $0
  ${If} $0 == ${EXIT_APP_OPEN}
    MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "${APP_NAME} is open or installing an update. Quit it from its Poké Ball icon in the taskbar's notification area, then click Retry." /SD IDCANCEL IDRETRY retry
    SetDetailsView show
    DetailPrint "Nothing was removed."
    Abort
  ${ElseIf} $0 != 0
    SetDetailsView show
    MessageBox MB_ICONSTOP|MB_OK "${APP_NAME} couldn't be removed completely. The details list says why." /SD IDOK
    Abort
  ${EndIf}

  DeleteRegKey HKCU "${UNINST_KEY}"
  SetOutPath "$TEMP"
  Delete "${UNINST_DIR}\${UNINST_EXE}"
  RMDir "${UNINST_DIR}"
SectionEnd
