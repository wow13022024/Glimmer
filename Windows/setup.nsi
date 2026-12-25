Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
!include "Win\COM.nsh"
!define PRODUCT "Glimmer"
!define PREVIOUS "微光智能"
!define STARTUP_ID "local.mooebing.glimmer"
!define RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GlimmerLocalAI"
Name "${PRODUCT}"
OutFile "installer.exe"
InstallDir "$LOCALAPPDATA\Programs\GlimmerLocalAI"
RequestExecutionLevel user
Var UpdateDir
Var Stage
Var PreviousDir
SetCompressor /SOLID lzma
SetCompressorDictSize 32
SetDatablockOptimize on
BrandingText "${PRODUCT}  v${VERSION}"
VIProductVersion "${VERSION}.${BUILD}"
VIAddVersionKey /LANG=2052 "ProductName" "${PRODUCT}"
VIAddVersionKey /LANG=2052 "FileDescription" "${PRODUCT} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${VERSION}.${BUILD}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "© ${PRODUCT}"
!define MUI_ICON "Halo.ico"
!define MUI_UNICON "Halo.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 ${PRODUCT}"
!define MUI_WELCOMEPAGE_TEXT "管理这台电脑上的本地模型。$\r$\n$\r$\n安装程序将创建桌面和开始菜单快捷方式。更新前请先在托盘菜单中退出正在运行的版本。$\r$\n$\r$\n安装包不包含模型权重。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT}.exe"
!define MUI_FINISHPAGE_RUN_TEXT "启动 ${PRODUCT}"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "请使用 64 位 Windows。"
    Abort
  ${EndIf}
  ; Only our signed-feed updater supplies a parent PID. Ordinary /S installs
  ; and the interactive wizard keep their original behavior.
  IfSilent 0 done
  ${GetParameters} $0
  ${GetOptions} $0 "/UPDATEPID=" $1
  IfErrors done
  IntOp $2 $1 + 0
  StrCmp $2 $1 0 invalid
  IntCmp $2 0 invalid invalid
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\GlimmerLocalAI" 0 invalid
  IfFileExists "$INSTDIR\${PRODUCT}.exe" 0 invalid
  System::Call 'kernel32::OpenProcess(i 0x100000, i 0, i r1) p.r0 ?e'
  Pop $2
  StrCmp $0 0 gone
  System::Call 'kernel32::WaitForSingleObject(p r0, i 300000) i.r2'
  System::Call 'kernel32::CloseHandle(p r0)'
  StrCmp $2 0 ready invalid
gone:
  ; ERROR_INVALID_PARAMETER when the original process has already exited.
  StrCmp $2 87 ready
invalid:
  SetErrorLevel 2
  Abort
ready:
  StrCpy $UpdateDir "$INSTDIR"
done:
FunctionEnd

; Never recursively delete an existing installation. Only remove packaged files.
Function CleanStage
  StrCmp $Stage "" done
  SetOutPath "$LOCALAPPDATA\Programs"
  StrCpy $INSTDIR "$Stage"
  !include "remove.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  StrCpy $INSTDIR "$UpdateDir"
  StrCpy $Stage ""
done:
FunctionEnd

Function RestoreApp
  StrCmp $UpdateDir "" done
  Call CleanStage
  Exec '"$UpdateDir\${PRODUCT}.exe" --update-failed'
  StrCpy $UpdateDir ""
done:
FunctionEnd
Function .onInstFailed
  Call RestoreApp
FunctionEnd
; Leave unrelated or retargeted shortcuts in place, even on uninstall.
!macro RemoveAppLink folder productName
  ${If} ${FileExists} "${folder}\${productName}.lnk"
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
    ${If} $0 P<> 0
      ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
      ${If} $1 P<> 0
        ${IPersistFile::Load} $1 '("${folder}\${productName}.lnk",${STGM_READ}).r2'
        ${If} $2 = 0
          ${IShellLink::GetPath} $0 '(.r3,${NSIS_MAX_STRLEN},0,4).r2'
        ${EndIf}
        ${IUnknown::Release} $1 ""
        ${If} $2 = 0
        ${AndIf} $3 == "$INSTDIR\${productName}.exe"
          Delete "${folder}\${productName}.lnk"
        ${EndIf}
      ${EndIf}
      ${IUnknown::Release} $0 ""
    ${EndIf}
  ${EndIf}
!macroend
Section
  SetShellVarContext current
  ${If} $UpdateDir != ""
    ; Stage beside the existing installation so both renames stay on one volume.
    ClearErrors
    GetTempFileName $0 "$LOCALAPPDATA\Programs"
    IfErrors failed
    Delete "$0"
    CreateDirectory "$0"
    IfErrors failed
    StrCpy $Stage "$0"
    StrCpy $PreviousDir "$Stage.previous"
    StrCpy $INSTDIR "$Stage"
  ${EndIf}
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors failed
  SetOverwrite on
  File /r "payload\*.*"
  IfErrors failed
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  IfErrors failed
  ${If} $UpdateDir != ""
    StrCpy $INSTDIR "$UpdateDir"
    SetOutPath "$LOCALAPPDATA\Programs"
    Rename "$INSTDIR" "$PreviousDir"
    IfErrors failed
    Rename "$Stage" "$INSTDIR"
    IfErrors restore
    Exec '"$INSTDIR\${PRODUCT}.exe"'
    IfErrors 0 installed
    Rename "$INSTDIR" "$Stage"
    IfErrors rollbackFailed
restore:
    Rename "$PreviousDir" "$INSTDIR"
    IfErrors rollbackFailed failed
rollbackFailed:
    MessageBox MB_ICONSTOP "无法恢复安装，请重新安装 Glimmer。原版本保留在 $PreviousDir"
    StrCpy $UpdateDir ""
    Goto failed
installed:
    StrCpy $Stage "$PreviousDir"
    Call CleanStage
  ${EndIf}
  ReadRegStr $4 HKCU "${UNKEY}" "DisplayIcon"
  ${If} $4 == "$INSTDIR\${PREVIOUS}.exe"
    !insertmacro RemoveAppLink "$DESKTOP" "${PREVIOUS}"
    !insertmacro RemoveAppLink "$SMPROGRAMS" "${PREVIOUS}"
    Delete "$INSTDIR\${PREVIOUS}.exe"
  ${EndIf}
  IfFileExists "$DESKTOP\${PRODUCT}.lnk" +2
  CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\${PRODUCT}.exe"
  IfFileExists "$SMPROGRAMS\${PRODUCT}.lnk" +2
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\${PRODUCT}.exe"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\${PRODUCT}.exe"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
  Goto complete
failed:
  Call RestoreApp
  SetErrorLevel 2
  Abort
complete:
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  ; Electron x64 registers a bare or quoted executable path, without arguments.
  ; Do not touch another installation or a user-retargeted startup command.
  SetRegView 64
  ReadRegStr $4 HKCU "${RUNKEY}" "${STARTUP_ID}"
  ${If} $4 == "$INSTDIR\${PRODUCT}.exe"
  ${OrIf} $4 == '"$INSTDIR\${PRODUCT}.exe"'
    DeleteRegValue HKCU "${RUNKEY}" "${STARTUP_ID}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${STARTUP_ID}"
  ${EndIf}
  SetRegView lastused
  !insertmacro RemoveAppLink "$DESKTOP" "${PRODUCT}"
  !insertmacro RemoveAppLink "$SMPROGRAMS" "${PRODUCT}"
  !include "remove.nsh"
  DeleteRegKey HKCU "${UNKEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
