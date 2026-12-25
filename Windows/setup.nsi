Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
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
  SetOutPath "$INSTDIR"
  SetOverwrite on
  File /r "payload\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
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
