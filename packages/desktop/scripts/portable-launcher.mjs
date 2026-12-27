/**
 * Changes electron-builder's portable launcher (portable.nsi) so it:
 *
 * - keeps the unpacked app and reuses it on the next start of the same build
 *   (unpacking takes about 5 seconds, everything else well under one);
 * - shows a small "preparing" box, but only when it has to unpack;
 * - never wipes the folder of a copy that is running: a different build then
 *   unpacks to a private temp folder instead.
 *
 * A marker file (`.agenticdeck-build`), written only after a complete unpack, holds the build id plus the
 * size and number of files. If any of them no longer match (interrupted unpack,
 * Windows cleaning up part of %TEMP%, another build), the app is unpacked again.
 */

const SECTION = /^Section\r?\n/m;
const UNPACK_START = /^[ \t]*RMDir \/r \$INSTDIR\r?\n[ \t]*SetOutPath \$INSTDIR\r?\n/m;
const EXTRACT = /^[ \t]*!insertmacro extractEmbeddedAppPackage\r?\n/m;
const ENV_SETUP = /^[ \t]*System::Call 'Kernel32::SetEnvironmentVariable\(t, t\)i \("PORTABLE_EXECUTABLE_DIR"/m;
const CLEANUP = /^[ \t]*RMDir \/r \$INSTDIR\r?\n(?=SectionEnd)/m;

const checkFunction = (buildId) => String.raw`
Var lcSplashHwnd
Var lcSplashBmp

; Minimalist dark splash matching the app canvas (#101114) and primary text (#eaecf0)
Function lcShowSplash
  System::Call 'user32::GetSystemMetrics(i 0) i .r0'
  System::Call 'user32::GetSystemMetrics(i 1) i .r1'
  System::Call 'user32::GetDC(p 0) p .r2'
  System::Call 'gdi32::GetDeviceCaps(p r2, i 90) i .r3'
  IntOp $4 360 * $3
  IntOp $4 $4 / 96
  IntOp $5 104 * $3
  IntOp $5 $5 / 96
  IntOp $6 $0 - $4
  IntOp $6 $6 / 2
  IntOp $7 $1 - $5
  IntOp $7 $7 / 2

  System::Call 'gdi32::CreateCompatibleDC(p r2) p .r8'
  System::Call 'gdi32::CreateCompatibleBitmap(p r2, i r4, i r5) p .s'
  Pop $lcSplashBmp
  System::Call 'gdi32::SelectObject(p r8, p $lcSplashBmp) p .r9'

  System::Call '*(i 0, i 0, i r4, i r5) p .r0'
  System::Call 'gdi32::CreateSolidBrush(i 0x00141110) p .r1'
  System::Call 'user32::FillRect(p r8, p r0, p r1)'
  System::Call 'gdi32::DeleteObject(p r1)'
  System::Call 'gdi32::CreateSolidBrush(i 0x00302926) p .r1'
  System::Call 'user32::FrameRect(p r8, p r0, p r1)'
  System::Call 'gdi32::DeleteObject(p r1)'

  IntOp $1 15 * $3
  IntOp $1 $1 / 96
  IntOp $1 0 - $1
  System::Call 'gdi32::CreateFont(i r1, i 0, i 0, i 0, i 400, i 0, i 0, i 0, i 1, i 0, i 0, i 5, i 0, t "Segoe UI") p .r1'
  System::Call 'gdi32::SelectObject(p r8, p r1) p .s'
  System::Call 'gdi32::SetBkMode(p r8, i 1)'
  System::Call 'gdi32::SetTextColor(p r8, i 0x00F0ECEA)'
  System::Call 'user32::DrawText(p r8, t "Preparing AgenticDeck for first use...", i -1, p r0, i 0x25)'
  Pop $3
  System::Call 'gdi32::SelectObject(p r8, p r3)'
  System::Call 'gdi32::DeleteObject(p r1)'

  System::Free $0
  System::Call 'gdi32::SelectObject(p r8, p r9)'
  System::Call 'gdi32::DeleteDC(p r8)'
  System::Call 'user32::ReleaseDC(p 0, p r2)'

  System::Call 'user32::CreateWindowEx(i 0x88, t "STATIC", t "", i 0x8000000E, i r6, i r7, i r4, i r5, p 0, p 0, p 0, p 0) p .s'
  Pop $lcSplashHwnd
  System::Call 'user32::SendMessage(p $lcSplashHwnd, i 0x0172, i 0, p $lcSplashBmp)'
  System::Call 'user32::ShowWindow(p $lcSplashHwnd, i 4)'
  System::Call 'user32::UpdateWindow(p $lcSplashHwnd)'
FunctionEnd

Function lcHideSplash
  StrCmp $lcSplashHwnd "" lcHideBmp
  StrCmp $lcSplashHwnd "0" lcHideBmp
  System::Call 'user32::DestroyWindow(p $lcSplashHwnd)'
  StrCpy $lcSplashHwnd ""
lcHideBmp:
  StrCmp $lcSplashBmp "" lcHideDone
  StrCmp $lcSplashBmp "0" lcHideDone
  System::Call 'gdi32::DeleteObject(p $lcSplashBmp)'
  StrCpy $lcSplashBmp ""
lcHideDone:
FunctionEnd

; $R4 = 1 when $INSTDIR holds a complete copy of this build. Changes nothing on disk.
Function lcCheckUnpacked
  StrCpy $R4 0
  ClearErrors
  FileOpen $R5 "$INSTDIR\.agenticdeck-build" r
  IfErrors lcCheckDone
  FileRead $R5 $R6
  FileClose $R5
  @{GetSize} "$INSTDIR" "/S=0B" $R7 $R8 $R9
  StrLen $R5 $R6
  IntOp $R7 $R7 - $R5
  IntOp $R8 $R8 - 1
  StrCmp $R6 "${buildId}|$R7|$R8" 0 lcCheckDone
  StrCpy $R4 1
  lcCheckDone:
FunctionEnd

`;

const CHOOSE_FOLDER = String.raw`
  InitPluginsDir
  StrCpy $R2 0
  lcCheck:
    ; App running from the fixed folder: its exe can't be opened for writing
    IfFileExists "$INSTDIR\@{APP_EXECUTABLE_FILENAME}" 0 lcLock
      ClearErrors
      FileOpen $R1 "$INSTDIR\@{APP_EXECUTABLE_FILENAME}" a
      IfErrors lcInUse
      FileClose $R1
  lcLock:
    ; Held until this launcher exits, so nobody else unpacks there meanwhile
    System::Call 'kernel32::CreateMutex(p 0, i 0, t "AgenticDeck-portable-unpack") p .R1 ?e'
    Pop $R3
    StrCmp $R3 183 0 lcOwned
    System::Call 'kernel32::CloseHandle(p R1)'
    ; Another launcher is unpacking or starting: wait up to 10 seconds
    IntOp $R2 $R2 + 1
    IntCmp $R2 100 lcPrivate 0 lcPrivate
    Sleep 100
    Goto lcCheck
  lcInUse:
    ; Same build already running: share its files
    Call lcCheckUnpacked
    StrCmp $R4 1 lcReuse lcPrivate
  lcOwned:
    Call lcCheckUnpacked
    StrCmp $R4 1 lcReuse lcUnpack
  lcPrivate:
    StrCpy $INSTDIR "$PLUGINSDIR\app"
  lcUnpack:
    Call lcShowSplash

`;

const extract = ({ buildId, bytes, files }) => String.raw`
      Var /GLOBAL packageArch
      !insertmacro identify_package
      !ifdef COMPRESS
        SetCompress off
      !endif
      !insertmacro compute_files_for_current_arch
      !ifdef COMPRESS
        SetCompress "@{COMPRESS}"
      !endif
      ; Straight into place: the marker below makes a half-done unpack harmless
      Nsis7z::Extract "$PLUGINSDIR\app-$packageArch.7z"
      @{GetSize} "$INSTDIR" "/S=0B" $R7 $R8 $R9
      IntCmp $R7 ${bytes} 0 lcRetry
      IntCmp $R8 ${files} lcComplete lcRetry lcComplete
      lcRetry:
        ; Something was missing (e.g. a file locked by antivirus): use electron-builder's slower, retrying unpack
        !insertmacro extractUsing7za "$PLUGINSDIR\app-$packageArch.7z"
        @{GetSize} "$INSTDIR" "/S=0B" $R7 $R8 $R9
        IntCmp $R7 ${bytes} 0 lcUnpacked
        IntCmp $R8 ${files} 0 lcUnpacked
      lcComplete:
        ClearErrors
        FileOpen $R5 "$INSTDIR\.agenticdeck-build" w
        IfErrors lcUnpacked
        FileWrite $R5 "${buildId}|$R7|$R8"
        FileClose $R5
      lcUnpacked:
      Delete "$PLUGINSDIR\app-$packageArch.7z"
      Call lcHideSplash
`;

const REUSE = String.raw`
  lcReuse:
  SetOutPath $INSTDIR

`;

const KEEP_FOLDER = String.raw`  ; Keep the fixed folder for the next start; only a private copy is removed
  StrCmp $INSTDIR "$PLUGINSDIR\app" 0 lcKeep
	RMDir /r $INSTDIR
  lcKeep:
`;

/** NSIS uses `${NAME}` too, so the templates above write it as `@{NAME}`. */
const nsis = (text) => text.replaceAll('@{', '${');

/**
 * @param {string} script electron-builder's portable.nsi
 * @param {{ buildId: string, bytes: number, files: number }} build unique id, and the least a complete unpack holds
 */
export function patchPortableScript(script, build) {
  if (!/^[\w.-]+$/.test(build.buildId)) throw new Error(`Invalid build id: ${build.buildId}`);
  const steps = [
    [SECTION, (match) => nsis(checkFunction(build.buildId)) + match],
    [UNPACK_START, (match) => nsis(CHOOSE_FOLDER) + match],
    [EXTRACT, () => nsis(extract(build))],
    [ENV_SETUP, (match) => nsis(REUSE) + match],
    [CLEANUP, () => nsis(KEEP_FOLDER)],
  ];
  let result = script;
  for (const [pattern, replace] of steps) {
    if (!pattern.test(result)) {
      throw new Error(`electron-builder changed its portable launcher (${pattern} not found): update portable-launcher.mjs`);
    }
    result = result.replace(pattern, replace);
  }
  return `!include "FileFunc.nsh"\n${result}`;
}
