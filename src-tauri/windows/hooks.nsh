!include "FileFunc.nsh"

!macro NSIS_HOOK_POSTUNINSTALL
  ; Only perform full user-data cleanup on an actual uninstall, never during an auto-update (/UPDATE).
  ${GetOptions} $CMDLINE "/UPDATE" $R0
  ${If} ${Errors}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Lyra"
    DeleteRegKey HKCU "Software\com.lyra.dev"
    DeleteRegKey HKCU "Software\Lyra"
    DeleteRegKey HKCU "Software\Classes\Applications\Lyra.exe"
    RMDir /r "$LOCALAPPDATA\com.lyra.dev"
    RMDir /r "$APPDATA\com.lyra.dev"
    ; Note: $DOCUMENTS\lyra (%USERPROFILE%\Documents\lyra) is intentionally NEVER touched.
  ${EndIf}
!macroend
