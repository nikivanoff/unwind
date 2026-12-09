; Additions to electron-builder's installer (package.json build.nsis.include).
;
; The installer always adds a Start menu shortcut and an entry under Windows
; "Installed apps" with an uninstaller. The desktop shortcut is the user's choice,
; asked once on a fresh install: build.nsis.createDesktopShortcut is false so the
; stock installer never creates one, and this file does it only on a Yes.
; A silent install (/S) answers No. An update keeps whatever is there.

!macro customInstall
  ${ifNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION "Add an UnWind shortcut to your desktop?$\r$\n$\r$\nUnWind is always in the Start menu." /SD IDNO IDNO unwindNoDesktopShortcut
      CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$DESKTOP\${SHORTCUT_NAME}.lnk" "${APP_ID}"
    unwindNoDesktopShortcut:
  ${endIf}
!macroend

; Uninstall removes the desktop shortcut too (the stock uninstaller skips it when
; createDesktopShortcut is false). Recordings and settings in %LOCALAPPDATA%\UnWind
; are kept: build.nsis.deleteAppDataOnUninstall is false.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    WinShell::UninstShortcut "$DESKTOP\${SHORTCUT_NAME}.lnk"
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${endIf}
!macroend
