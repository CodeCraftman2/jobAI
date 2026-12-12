; JobAI sets up its Whisper venv and .env in its data folder on first launch,
; so the installer does not bootstrap them into the install directory.
; The finish page only checks (scripts/check-speech-setup.ps1) and shows
; whether Python, Whisper and the model are already there.

; ── Data folder ──
; The data folder defaults to %APPDATA%\jobai. A fresh install offers a page
; to pick another one; the choice is a one-line pointer file,
; %APPDATA%\jobai\data-location.txt (UTF-16LE with a BOM), which the app reads
; at startup (src/core/data-location.js). Later moves are made in the app's
; Settings, which also copies the data.

Var jobaiPointerDir   ; the folder named in the pointer file, "" if none

; Reads the pointer into $jobaiPointerDir. Expects SetShellVarContext current.
!macro JobAIReadPointer
  Push $0
  Push $1
  Push $2
  StrCpy $jobaiPointerDir ""
  ClearErrors
  FileOpen $0 "$APPDATA\jobai\data-location.txt" r
  ${IfNot} ${Errors}
    FileReadWord $0 $1
    ${If} $1 = 65279
      FileReadUTF16LE $0 $jobaiPointerDir
    ${Else}
      FileSeek $0 0 SET
      FileRead $0 $jobaiPointerDir
    ${EndIf}
    FileClose $0
    ${Do}
      StrCpy $2 $jobaiPointerDir 1 -1
      ${If} $2 == "$\n"
      ${OrIf} $2 == "$\r"
        StrCpy $jobaiPointerDir $jobaiPointerDir -1
      ${Else}
        ${ExitDo}
      ${EndIf}
    ${Loop}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro JobAIRestoreShellContext
  ${if} $installMode == "all"
    SetShellVarContext all
  ${endif}
!macroend

; A page after "Choose install location": where the data goes.
!macro customPageAfterChangeDir
  Var jobaiDataDir        ; chosen on this page; "" when the page was skipped
  Var jobaiDataDirError
  Var jobaiDataDirCreated ; the folder this page created ("" if it existed): removed again on cancel/rollback

  Function JobAIDataDirPre
    SetShellVarContext current
    ; Already set up (an update or reinstall): moving existing data is done in
    ; Settings, which copies it. Here it would only point at an empty folder.
    ${If} ${FileExists} "$APPDATA\jobai\data-location.txt"
    ${OrIf} ${FileExists} "$APPDATA\jobai\.env"
      StrCpy $jobaiDataDir ""
      !insertmacro JobAIRestoreShellContext
      Abort
    ${EndIf}
    ${If} $jobaiDataDir == ""
      StrCpy $jobaiDataDir "$APPDATA\jobai"
    ${EndIf}
    !insertmacro JobAIRestoreShellContext
  FunctionEnd

  Function JobAIDataDirShow
    ; "Space required" is the app's size, which says nothing about the data.
    Push $0
    FindWindow $0 "#32770" "" $HWNDPARENT
    GetDlgItem $0 $0 1023
    ShowWindow $0 ${SW_HIDE}
    Pop $0
  FunctionEnd

  Function JobAIDataDirLeave
    Push $0
    Push $1
    Push $2
    StrCpy $jobaiDataDirError ""
    ; Drop a trailing backslash, but keep "X:\" as is.
    StrLen $0 $jobaiDataDir
    StrCpy $1 $jobaiDataDir 1 -1
    ${If} $0 > 3
    ${AndIf} $1 == "\"
      StrCpy $jobaiDataDir $jobaiDataDir -1
    ${EndIf}
    ; A full path: "X:\..." or "\\server\share\...".
    StrCpy $1 $jobaiDataDir 2 1
    StrCpy $2 $jobaiDataDir 2
    ${If} $1 != ":\"
    ${AndIf} $2 != "\\"
      StrCpy $jobaiDataDirError "Use a full path, for example X:\integration\jobai."
    ${EndIf}
    StrLen $0 $jobaiDataDir
    ${If} $jobaiDataDirError == ""
    ${AndIf} $0 <= 3
      StrCpy $jobaiDataDirError "Pick a folder, not a whole drive, for example X:\integration\jobai."
    ${EndIf}
    ; Not inside the install folder: updates replace it, uninstalling removes it.
    ${If} $jobaiDataDirError == ""
      StrCpy $2 "$INSTDIR\"
      StrLen $0 $2
      StrCpy $1 "$jobaiDataDir\" $0
      ${If} $1 == $2
        StrCpy $jobaiDataDirError "That folder is inside Termax's install folder ($INSTDIR), which updates replace and uninstalling removes. Pick another folder."
      ${EndIf}
    ${EndIf}
    ; Can it be created and written to?
    ${If} $jobaiDataDirError == ""
      ; A folder made for an earlier choice on this page goes again (only if still empty).
      ${If} $jobaiDataDirCreated != ""
      ${AndIf} $jobaiDataDirCreated != $jobaiDataDir
        RMDir "$jobaiDataDirCreated"
        StrCpy $jobaiDataDirCreated ""
      ${EndIf}
      ${IfNot} ${FileExists} "$jobaiDataDir*.*"
        StrCpy $jobaiDataDirCreated $jobaiDataDir
      ${EndIf}
      ClearErrors
      CreateDirectory "$jobaiDataDir"
      FileOpen $0 "$jobaiDataDir\.jobai-write-test" w
      ${If} ${Errors}
        StrCpy $jobaiDataDirError "Termax cannot create or write to $jobaiDataDir. Pick a folder you can write to."
      ${Else}
        FileWrite $0 "test"
        FileClose $0
        Delete "$jobaiDataDir\.jobai-write-test"
      ${EndIf}
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
    ${If} $jobaiDataDirError != ""
      MessageBox MB_OK|MB_ICONEXCLAMATION "$jobaiDataDirError"
      Abort
    ${EndIf}
  FunctionEnd

  ; With allowToChangeInstallationDirectory, electron-builder has already
  ; defined MUI_PAGE_CUSTOMFUNCTION_PRE (instFilesPre) for the install-files
  ; page that follows this one. Set it aside for this page, then put it back.
  !ifdef MUI_PAGE_CUSTOMFUNCTION_PRE
    !undef MUI_PAGE_CUSTOMFUNCTION_PRE
    !define JOBAI_RESTORE_INSTFILES_PRE
  !endif

  !define MUI_PAGE_HEADER_TEXT "Choose the data folder"
  !define MUI_PAGE_HEADER_SUBTEXT "Where Termax keeps its settings, API keys and speech models."
  !define MUI_DIRECTORYPAGE_TEXT_TOP "Termax keeps its settings, saved API keys, the local Whisper install and its downloaded models in this folder. Whisper and a model can take a few GB, so pick a drive with room.$\r$\n$\r$\nYou can change it later in Termax's Settings (Data Folder), and test a folder there first."
  !define MUI_DIRECTORYPAGE_TEXT_DESTINATION "Data folder"
  !define MUI_DIRECTORYPAGE_VARIABLE $jobaiDataDir
  !define MUI_PAGE_CUSTOMFUNCTION_PRE JobAIDataDirPre
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW JobAIDataDirShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE JobAIDataDirLeave
  !insertmacro MUI_PAGE_DIRECTORY

  !ifdef JOBAI_RESTORE_INSTFILES_PRE
    !define MUI_PAGE_CUSTOMFUNCTION_PRE instFilesPre
    !undef JOBAI_RESTORE_INSTFILES_PRE
  !endif
!macroend

; Replaces electron-builder's finish page: same "Run Termax" checkbox, plus the
; local speech check. Silent installs skip pages, so they skip the check too.
!macro customFinishPage
  Var jobaiSpeechStatus

  Function JobAIFinishPre
    InitPluginsDir
    File "/oname=$PLUGINSDIR\check-speech-setup.ps1" "${PROJECT_DIR}\scripts\check-speech-setup.ps1"
    ; Whisper lives in the installing user's data folder: the one picked on
    ; the data-folder page, else the one an earlier install pointed at.
    SetShellVarContext current
    ${If} $jobaiDataDir != ""
      StrCpy $jobaiPointerDir $jobaiDataDir
    ${Else}
      !insertmacro JobAIReadPointer
      ${If} $jobaiPointerDir == ""
        StrCpy $jobaiPointerDir "$APPDATA\jobai"
      ${EndIf}
    ${EndIf}
    nsExec::ExecToStack /TIMEOUT=30000 `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\check-speech-setup.ps1" -DataDir "$jobaiPointerDir"`
    Pop $0
    Pop $jobaiSpeechStatus
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
    ${if} $0 != 0
      StrCpy $jobaiSpeechStatus "Could not check for Whisper here. Termax checks again when it starts."
    ${endif}
  FunctionEnd

  ; Same as electron-builder's own StartApp.
  Function StartApp
    ${if} ${isUpdated}
      StrCpy $1 "--updated"
    ${else}
      StrCpy $1 ""
    ${endif}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_PRE JobAIFinishPre
  !define MUI_FINISHPAGE_TEXT_LARGE
  !define MUI_FINISHPAGE_TEXT "$(^Name) is installed.$\r$\n$\r$\nLocal speech (Whisper):$\r$\n$jobaiSpeechStatus$jobaiOriginsNote"
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !insertmacro MUI_PAGE_FINISH
!macroend

; ── Atomic install ──
; The install either completes or leaves exactly what was there before. The
; work is done by scripts/install-transaction.ps1 (see its header): before any
; file is copied it journals the change, snapshots the app's registry keys and
; shortcuts, and moves an existing install aside, so the new files go into an
; empty folder. At the end of the install section the change is committed.
; Any failure is undone from the journal:
;   - Abort in a section, or the wizard closing mid-install: right away
;     (.onInstFailed / .onGUIEnd);
;   - electron-builder's own "Quit" on errors, a killed installer, power loss:
;     no hook runs, so the next installer run (customInit) or the next sign-in
;     (a RunOnce entry the journal adds) rolls it back.

; The uninstaller is built from this same script (BUILD_UNINSTALLER): none of this is in it.
!ifndef BUILD_UNINSTALLER
  Var jobaiTx            ; "1" from begin until commit; "done" after commit
  Var jobaiOriginsNote   ; finish-page note about OLLAMA_ORIGINS

  ; MUI's own .onUserAbort calls this; defining .onUserAbort directly would clash.
  ; (.onGUIEnd is not generated by MUI here, so customHeader defines it.)
  !define MUI_CUSTOMFUNCTION_ABORT JobAIOnUserAbort
!endif

; Run the transaction script with the arguments in $R9. $0 = exit code, $1 = its output.
!macro JobAITx ARGS
  StrCpy $R9 `${ARGS}`
  Call JobAIRunTx
!macroend

!macro customHeader
!ifndef BUILD_UNINSTALLER
  Function JobAIRunTx
    ${IfNot} ${FileExists} "$PLUGINSDIR\install-transaction.ps1"
      InitPluginsDir
      File "/oname=$PLUGINSDIR\install-transaction.ps1" "${PROJECT_DIR}\scripts\install-transaction.ps1"
    ${EndIf}
    nsExec::ExecToStack /TIMEOUT=600000 `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-transaction.ps1" $R9`
    Pop $0
    Pop $1
  FunctionEnd

  Function JobAIRollback
    ${If} $jobaiTx == "1"
      SetDetailsPrint textonly
      DetailPrint "Install did not finish: putting things back as they were..."
      !insertmacro JobAITx "-Mode recover"
      ${If} $0 != 0
        MessageBox MB_OK|MB_ICONEXCLAMATION "Termax could not finish undoing the incomplete install:$\r$\n$1$\r$\n$\r$\nIt tries again the next time you sign in or run this installer." /SD IDOK
      ${EndIf}
      StrCpy $jobaiTx ""
    ${EndIf}
    ; A data folder created on the data-folder page, still empty: remove it.
    ${If} $jobaiDataDirCreated != ""
      RMDir "$jobaiDataDirCreated"
    ${EndIf}
  FunctionEnd

  Function JobAIOnUserAbort
    Call JobAIRollback
  FunctionEnd

  ; The wizard closed while the install had begun but not committed.
  Function .onGUIEnd
    ${If} $jobaiTx == "1"
      Call JobAIRollback
    ${EndIf}
  FunctionEnd

  Function .onInstFailed
    Call JobAIRollback
  FunctionEnd

  ; Before electron-builder's "install" section: set the existing install aside.
  Section "-jobaiBegin"
    ; electron-builder hides the status line (SetDetailsPrint none); show our steps in it.
    SetDetailsPrint textonly
    ; Close Termax running from this folder first, or its files cannot move.
    !insertmacro customCheckAppRunning
    DetailPrint "Preparing a safe install (it is undone if anything fails)..."
    ReadRegStr $2 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName
    StrCpy $3 "$DESKTOP\${SHORTCUT_NAME}.lnk|$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
    ${If} $2 != ""
    ${AndIf} $2 != "${SHORTCUT_NAME}"
      StrCpy $3 "$3|$DESKTOP\$2.lnk|$SMPROGRAMS\$2.lnk"
    ${EndIf}
    !insertmacro JobAITx `-Mode begin -Dir "$INSTDIR" -AppExe "${APP_EXECUTABLE_FILENAME}" -InstallKey "${INSTALL_REGISTRY_KEY}" -UninstallKey "${UNINSTALL_REGISTRY_KEY}" -Shortcuts "$3"`
    ${If} $0 == 0
      StrCpy $jobaiTx "1"
      ${If} $jobaiDataDirCreated != ""
        !insertmacro JobAITx `-Mode track -Name DataDirCreated -Value "$jobaiDataDirCreated"`
      ${EndIf}
    ${ElseIf} $0 == 3
      MessageBox MB_OK|MB_ICONSTOP "$INSTDIR already contains other files.$\r$\n$\r$\nTermax installs into its own folder so that an install that fails can be removed completely. Go back and choose an empty or new folder." /SD IDOK
      Abort
    ${ElseIf} $0 == 4
      MessageBox MB_OK|MB_ICONSTOP "The current Termax in $INSTDIR is in use, so it cannot be updated safely.$\r$\n$\r$\nClose Termax (and any window showing that folder), then run the installer again. Nothing was changed." /SD IDOK
      Abort
    ${Else}
      MessageBox MB_OK|MB_ICONSTOP "Termax could not prepare the install ($0):$\r$\n$1$\r$\n$\r$\nNothing was changed." /SD IDOK
      Abort
    ${EndIf}
  SectionEnd
!endif
!macroend

; A run that was cut short (killed, power loss, or electron-builder's Quit):
; undo it before this one starts.
!macro customInit
  ReadRegStr $0 HKCU "Software\Termax\Installer" "Pending"
  ${If} $0 == "1"
    !insertmacro JobAITx "-Mode recover"
  ${EndIf}
!macroend

; Only the app running from this install folder counts as "the app is running".
; The default check (taskkill /im by name) would also close any other program
; with the same executable name (the app was once Code.exe, like VS Code).
!macro customCheckAppRunning
  ; WMI, not Get-Process: the (un)installer is 32-bit, and a 32-bit PowerShell
  ; cannot read the .Path of a 64-bit process, so nothing would ever match.
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "if (Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -eq '$INSTDIR\${APP_EXECUTABLE_FILENAME}' }) { exit 0 } else { exit 1 }"`
  Pop $R0
  ${if} $R0 == 0
    ${ifNot} ${isUpdated}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK jobaiStopApp
      Quit
    ${endIf}
    jobaiStopApp:
    DetailPrint `Closing running "${PRODUCT_NAME}"...`
    nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -eq '$INSTDIR\${APP_EXECUTABLE_FILENAME}' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 1500"`
    Pop $R0
  ${endIf}
!macroend

; Write the pointer for a data folder picked on the data-folder page.
!macro customInstall
  SetDetailsPrint textonly
  ${If} $jobaiDataDir != ""
    SetShellVarContext current
    ${If} $jobaiDataDir != "$APPDATA\jobai"
      Push $0
      CreateDirectory "$jobaiDataDir"
      ; Journaled first, so a failed install removes them again.
      ${IfNot} ${FileExists} "$APPDATA\jobai\*.*"
        !insertmacro JobAITx `-Mode track -Name PointerDirCreated -Value "$APPDATA\jobai"`
      ${EndIf}
      !insertmacro JobAITx `-Mode track -Name PointerFile -Value "$APPDATA\jobai\data-location.txt"`
      CreateDirectory "$APPDATA\jobai"
      FileOpen $0 "$APPDATA\jobai\data-location.txt" w
      FileWriteWord $0 65279
      FileWriteUTF16LE $0 "$jobaiDataDir$\r$\n"
      FileClose $0
      Pop $0
    ${EndIf}
    !insertmacro JobAIRestoreShellContext
  ${EndIf}

  ; JobFill (Chrome extension) calls Ollama from chrome-extension://..., which
  ; Ollama refuses unless OLLAMA_ORIGINS allows it. Added to the user's own
  ; value (never replacing it); the uninstaller takes it out again.
  DetailPrint "Letting the JobFill extension use Ollama on this PC..."
  !insertmacro JobAITx "-Mode set-origins"
  StrCpy $jobaiOriginsNote ""
  ${If} $0 == 0
    ${If} $1 == "added-restart"
      StrCpy $jobaiOriginsNote "$\r$\n$\r$\nJobFill can now use Ollama. Restart Ollama (quit it from the tray, then open it) so it picks this up."
    ${ElseIf} $1 == "added"
      StrCpy $jobaiOriginsNote "$\r$\n$\r$\nJobFill is allowed to use Ollama on this PC."
    ${EndIf}
  ${EndIf}

  ; Everything is in place: drop the journal and the previous version.
  DetailPrint "Finishing up..."
  !insertmacro JobAITx "-Mode commit"
  StrCpy $jobaiTx "done"
!macroend

; Only Termax's own files in a data folder the user chose. That folder may be
; shared with other things (X:\integration, say), so it is never removed
; wholesale: what else is in it stays, and the folder goes only if empty.
!macro JobAIRemoveDataFiles DIR
  Delete "${DIR}\.env"
  Delete "${DIR}\secrets.enc.json"
  Delete "${DIR}\.jobai-firstrun-completed"
  Delete "${DIR}\model-health.json"
  Delete "${DIR}\Local State"
  Delete "${DIR}\Preferences"
  Delete "${DIR}\DevToolsActivePort"
  Delete "${DIR}\SharedStorage"
  Delete "${DIR}\lockfile"
  RMDir /r "${DIR}\.venv-whisper"
  RMDir /r "${DIR}\.whisper-models"
  RMDir /r "${DIR}\ocr"
  RMDir /r "${DIR}\Cache"
  RMDir /r "${DIR}\Code Cache"
  RMDir /r "${DIR}\GPUCache"
  RMDir /r "${DIR}\DawnCache"
  RMDir /r "${DIR}\DawnGraphiteCache"
  RMDir /r "${DIR}\DawnWebGPUCache"
  RMDir /r "${DIR}\GrShaderCache"
  RMDir /r "${DIR}\ShaderCache"
  RMDir /r "${DIR}\blob_storage"
  RMDir /r "${DIR}\Crashpad"
  RMDir /r "${DIR}\Network"
  RMDir /r "${DIR}\Shared Dictionary"
  RMDir /r "${DIR}\Session Storage"
  RMDir /r "${DIR}\Local Storage"
  RMDir "${DIR}"
!macroend

; Settings, API keys, the Whisper venv and models live in the data folder
; (%APPDATA%\jobai, or the folder its pointer names). Left behind, a
; reinstall finds them and skips setup, so a real uninstall offers to remove
; them. Updates and silent runs (the rollback above) keep them.
; electron-builder's deleteAppDataOnUninstall is NOT used: it would also
; delete %APPDATA%\Termax (named after the product), which is not where the
; data lives: main.js keeps it in %APPDATA%\jobai or the chosen folder.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Take JobFill's entry back out of OLLAMA_ORIGINS (only if the installer added it).
    InitPluginsDir
    File "/oname=$PLUGINSDIR\install-transaction.ps1" "${PROJECT_DIR}\scripts\install-transaction.ps1"
    nsExec::ExecToStack /TIMEOUT=60000 `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-transaction.ps1" -Mode unset-origins`
    Pop $0
    Pop $0
    ; Electron keeps userData per user, also for an all-users install.
    SetShellVarContext current
    !insertmacro JobAIReadPointer
    ${If} $jobaiPointerDir != ""
    ${AndIf} ${FileExists} "$jobaiPointerDir\*.*"
      ${If} ${Cmd} `MessageBox MB_YESNO|MB_ICONQUESTION "Also delete your JobAI settings, saved API keys, local Whisper install and downloaded models?$\r$\n$\r$\n($jobaiPointerDir)$\r$\n$\r$\nOnly Termax's own files are removed there; anything else in that folder stays.$\r$\n$\r$\nChoose Yes for a clean reinstall that runs setup again." /SD IDNO IDYES`
        !insertmacro JobAIRemoveDataFiles "$jobaiPointerDir"
        RMDir /r "$APPDATA\jobai"
      ${EndIf}
    ${ElseIf} ${FileExists} "$APPDATA\jobai\*.*"
      ${If} ${Cmd} `MessageBox MB_YESNO|MB_ICONQUESTION "Also delete your JobAI settings, saved API keys, local Whisper install and downloaded models?$\r$\n$\r$\n($APPDATA\jobai)$\r$\n$\r$\nChoose Yes for a clean reinstall that runs setup again." /SD IDNO IDYES`
        RMDir /r "$APPDATA\jobai"
      ${EndIf}
    ${EndIf}
    !insertmacro JobAIRestoreShellContext
  ${endIf}
!macroend
