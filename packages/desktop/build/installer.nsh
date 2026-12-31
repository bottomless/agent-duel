; Included by electron-builder into the Windows installer.

; A one-click per-user installer names its folder after the package (@getpaseodesktop), not the
; product. A first install goes to "Agent Duel" instead; an existing install, or a folder chosen
; with /D, keeps its location.
!macro customInit
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 == ""
  ${AndIf} $INSTDIR == "$LocalAppData\Programs\${APP_FILENAME}"
    StrCpy $INSTDIR "$LocalAppData\Programs\${PRODUCT_NAME}"
  ${EndIf}
!macroend

; Replaces electron-builder's check after the old version is uninstalled. When another program holds
; a file in the install folder open, the uninstaller puts the old version back and fails. The default
; check then shows the error and quits. An in-app update has closed the app by then, so open the old
; version again.
!macro customUnInstallCheck
  ${IfNot} ${Errors}
  ${AndIf} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    ${If} ${isForceRun}
    ${AndIf} ${FileExists} "$appExe"
      ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" "--updated"
    ${EndIf}
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend
