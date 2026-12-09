; Phanes (antes Creative Studio) — Windows Installer (NSIS 3 / MUI2)
; Outputs: dist\Phanes Setup.exe
; Este arquivo é UTF-8 com BOM (necessário para os textos acentuados).
;
; Renomeação: a chave de desinstalação, a pasta de dados (%LOCALAPPDATA%\CreativeStudio) e os
; binários MCP/sandbox mantêm os nomes antigos — atualizar sobre uma instalação existente cai
; na mesma pasta (InstallDirRegKey) e as configurações MCP dos clientes continuam válidas.
; A seção principal remove o executável, o desinstalador e os atalhos com o nome antigo.
;
; Identidade visual: arte da prancha órfica com títulos em EB Garamond (scripts\build\installer-assets\render.cjs,
; um bitmap por escala do Windows), páginas internas na noite do app com fios dourados, barra de título,
; botões e campos no tema escuro nativo do Windows 10/11 (sem plugins de terceiros).

Unicode true
SetCompressor zlib
ManifestDPIAware true
SetFont "Segoe UI" 9

!ifndef PRODUCT_VERSION
  !define PRODUCT_VERSION "1.0.0"
!endif
!ifndef RUNTIME_SOURCE
  !define RUNTIME_SOURCE "..\..\build-runtime"
!endif

!define PRODUCT_NAME "Phanes"
!define PRODUCT_PUBLISHER "Phanes"
!define PRODUCT_EXE "Phanes.exe"
!define UNINSTALL_EXE "Uninstall Phanes.exe"
!define LEGACY_NAME "Creative Studio"
!define PRODUCT_TAGLINE "Edição de vídeo profissional e produção por agentes"
!define PRODUCT_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\CreativeStudio"
!define WEBVIEW2_CLIENT_GUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define WEBVIEW2_BOOTSTRAPPER_URL "https://go.microsoft.com/fwlink/p/?LinkId=2124703"

; Paleta (noite e ouro do aplicativo; C_BG é o mesmo tom liso da coluna de texto da arte)
!define C_BG "15110E"
!define C_FIELD "1C1712"
!define C_EDGE "66503B"
!define C_TEXT "E6DCCB"
!define C_MUTED "A39A8A"
!define C_ACCENT "EEB879"
!define C_RULE "3A2F21"
; COLORREF (0x00BBGGRR) para a barra de título do Windows 11
!define CR_BG 0x000E1115
!define CR_TEXT 0x00CBDCE6
!define CR_RULE 0x00212F3A

!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"

Name "${PRODUCT_NAME}"
!ifdef PREVIEW_ONLY
  ; Build de pré-visualização: mesmas telas, sem empacotar o runtime (apenas para revisar o visual).
  OutFile "..\..\dist\Phanes Setup (preview).exe"
  InstallDir "$TEMP\PhanesInstallerPreview"
!else
  OutFile "..\..\dist\Phanes Setup.exe"
  InstallDir "$LOCALAPPDATA\Programs\Phanes"
  InstallDirRegKey HKCU "${PRODUCT_UNINST_KEY}" "InstallLocation"
!endif
!ifdef PHANES_UI_TEST
  !ifndef PREVIEW_ONLY
    !error "PHANES_UI_TEST só pode ser usado no executável de prévia isolado."
  !endif
!endif
RequestExecutionLevel user
ShowInstDetails hide
ShowUnInstDetails hide
; Sem texto de marca no rodapé: a versão já aparece na página de boas-vindas.
BrandingText " "

VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey "CompanyName" "${PRODUCT_PUBLISHER}"
VIAddVersionKey "FileDescription" "Instalador do ${PRODUCT_NAME}"
VIAddVersionKey "FileVersion" "${PRODUCT_VERSION}"
VIAddVersionKey "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey "LegalCopyright" "© ${PRODUCT_PUBLISHER}"

!if /FILEEXISTS "..\..\src-tauri\icons\icon.ico"
  !define MUI_ICON "..\..\src-tauri\icons\icon.ico"
  !define MUI_UNICON "..\..\src-tauri\icons\icon.ico"
!endif

; --- Identidade visual ---
; A arte (prancha órfica pontilhada + títulos em EB Garamond) vem de installer-assets\render.cjs, em um
; bitmap por escala do Windows (100–200%). A escala é escolhida pelo DPI do sistema e o bitmap é carregado
; no tamanho exato do controle, então o pontilhado não é reamostrado.
!define MUI_BGCOLOR "${C_BG}"
!define MUI_TEXTCOLOR "${C_TEXT}"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "installer-assets\header-100.bmp"
!define MUI_HEADERIMAGE_UNBITMAP "installer-assets\header-100.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP "installer-assets\welcome-100.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "installer-assets\welcome-100.bmp"
!define MUI_INSTFILESPAGE_COLORS "${C_ACCENT} ${C_FIELD}"
!define MUI_INSTFILESPAGE_PROGRESSBAR "colored"
!define MUI_CUSTOMFUNCTION_GUIINIT DarkGuiInit
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.DarkGuiInit

!define MUI_ABORTWARNING
!define MUI_ABORTWARNING_TEXT "Deseja cancelar a instalação do ${PRODUCT_NAME}?"
!define MUI_CUSTOMFUNCTION_ABORT GuardInstallerClose

; --- Textos (os títulos das páginas de boas-vindas e conclusão estão desenhados na arte) ---
!define MUI_WELCOMEPAGE_TITLE "Instalar o ${PRODUCT_NAME}"
!define MUI_WELCOMEPAGE_TEXT "Versão ${PRODUCT_VERSION}. Instalação para este usuário.$\r$\nSeus projetos e configurações são preservados."
!define MUI_FINISHPAGE_TITLE "Instalação do ${PRODUCT_NAME}"
!define MUI_FINISHPAGE_TEXT "O Phanes está pronto para abrir."

!define MUI_PAGE_CUSTOMFUNCTION_SHOW WelcomeShow
!define MUI_PAGE_CUSTOMFUNCTION_DESTROYED FreePrimaryImage
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_HEADER_TEXT "Instalando"
!define MUI_PAGE_HEADER_SUBTEXT "Copiando os arquivos do ${PRODUCT_NAME}."
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ProgressShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE FreeProgressImage
!insertmacro MUI_PAGE_INSTFILES
!define MUI_PAGE_CUSTOMFUNCTION_SHOW FinishShow
!define MUI_PAGE_CUSTOMFUNCTION_DESTROYED FreePrimaryImage
!insertmacro MUI_PAGE_FINISH

!define MUI_PAGE_HEADER_TEXT "Desinstalar o ${PRODUCT_NAME}"
!define MUI_PAGE_HEADER_SUBTEXT "Remove o aplicativo. Seus projetos e configurações ficam guardados."
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.DarkenPage
!insertmacro MUI_UNPAGE_CONFIRM
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.DarkenPage
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "PortugueseBR"
!insertmacro MUI_LANGUAGE "English"

; --- Tema escuro ---
; Extrai a arte da escala do sistema para $PLUGINSDIR (ph-*.bmp).
!macro PH_ART_FILES UN PCT
  File "/oname=$PLUGINSDIR\ph-header.bmp" "installer-assets\header-${PCT}.bmp"
  !if "${UN}" == ""
    File "/oname=$PLUGINSDIR\ph-welcome.bmp" "installer-assets\welcome-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-progress.bmp" "installer-assets\progress-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-finish.bmp" "installer-assets\finish-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-webview.bmp" "installer-assets\webview-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-install-action.bmp" "installer-assets\action-install-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-open-action.bmp" "installer-assets\action-open-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-folder-action.bmp" "installer-assets\action-folder-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-details-action.bmp" "installer-assets\action-details-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-close-action.bmp" "installer-assets\action-close-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-prepare-action.bmp" "installer-assets\action-prepare-${PCT}.bmp"
    File "/oname=$PLUGINSDIR\ph-retry-action.bmp" "installer-assets\action-retry-${PCT}.bmp"
  !endif
!macroend

; out = in * num / den
!macro PH_SCALE OUT IN NUM DEN
  IntOp ${OUT} ${IN} * ${NUM}
  IntOp ${OUT} ${OUT} / ${DEN}
!macroend

!macro DARK_THEME_FUNCTIONS UN
; $0 = controle de imagem, $1 = arquivo .bmp; carrega no tamanho exato do controle. Saída: $2 = novo HBITMAP.
Function ${UN}PhSetImage
  Push $3
  Push $4
  Push $5
  System::Call '*(i,i,i,i) p .r5'
  System::Call 'user32::GetClientRect(p r0, p r5)'
  System::Call '*$5(i,i,i .r3,i .r4)'
  System::Free $5
  System::Call 'user32::LoadImage(p 0, t r1, i 0, i r3, i r4, i 0x10) p .r2'
  SendMessage $0 0x172 0 $2 $5 ; STM_SETIMAGE: devolve o bitmap anterior
  ${If} $5 <> 0
    System::Call 'gdi32::DeleteObject(p r5)'
  ${EndIf}
  Pop $5
  Pop $4
  Pop $3
FunctionEnd

; Botões, campos e barras de rolagem no tema escuro nativo do Windows 10/11 (ignorado nas versões antigas).
Function ${UN}PhDarkControl
  System::Call 'uxtheme::SetWindowTheme(p r0, w "DarkMode_Explorer", p 0)'
FunctionEnd

; Troca o sulco claro (SS_ETCHEDHORZ) por um fio dourado discreto.
Function ${UN}PhRule
  ; estilo: tira SS_ETCHEDHORZ (tipo 0x1F) e SS_SUNKEN (0x1000); estendido: sem bordas 3D
  System::Call 'user32::GetWindowLong(p r0, i -16) i .r1'
  IntOp $1 $1 & 0x7FFFEFE0
  System::Call 'user32::SetWindowLong(p r0, i -16, i r1)'
  System::Call 'user32::GetWindowLong(p r0, i -20) i .r1'
  IntOp $1 $1 & 0x7FFDFDFF
  System::Call 'user32::SetWindowLong(p r0, i -20, i r1)'
  System::Call 'user32::SetWindowPos(p r0, p 0, i 0, i 0, i 0, i 0, i 0x37)'
  SetCtlColors $0 "" ${C_RULE}
FunctionEnd

Function ${UN}DarkGuiInit
  SetCtlColors $HWNDPARENT "" ${C_BG}
  ; barra de título escura, com legenda e borda nos tons do app (Windows 11; no 10 só o modo escuro)
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 1, i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 35, *i ${CR_BG}, i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 36, *i ${CR_TEXT}, i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 34, *i ${CR_RULE}, i 4)'
  ; texto de marca vazio (1028), sua cópia em relevo (1256) e o sulco ao lado dele (1035)
  ; O NSIS volta a exibir esses controles a cada página; com tamanho zero eles não pintam nada.
  GetDlgItem $0 $HWNDPARENT 1028
  System::Call 'user32::SetWindowPos(p r0, p 0, i 0, i 0, i 0, i 0, i 0x16)'
  GetDlgItem $0 $HWNDPARENT 1256
  System::Call 'user32::SetWindowPos(p r0, p 0, i 0, i 0, i 0, i 0, i 0x16)'
  ; nas páginas internas o NSIS troca o fio 1045 pelo 1035 (ao lado do texto de marca): mesma largura do 1045
  GetDlgItem $1 $HWNDPARENT 1045
  System::Call '*(i,i,i,i) p .r2'
  System::Call 'user32::GetWindowRect(p r1, p r2)'
  System::Call 'user32::MapWindowPoints(p 0, p $HWNDPARENT, p r2, i 2)'
  System::Call '*$2(i .r3, i .r4, i .r5, i .r6)'
  System::Free $2
  IntOp $5 $5 - $3
  IntOp $6 $6 - $4
  GetDlgItem $0 $HWNDPARENT 1035
  System::Call 'user32::SetWindowPos(p r0, p 0, i r3, i r4, i r5, i r6, i 0x14)'
  Call ${UN}PhRule
  ; fios dourados: abaixo do cabeçalho (1036) e acima dos botões (1045)
  GetDlgItem $0 $HWNDPARENT 1036
  Call ${UN}PhRule
  GetDlgItem $0 $HWNDPARENT 1045
  Call ${UN}PhRule
  ; botões Voltar / Próximo / Cancelar
  GetDlgItem $0 $HWNDPARENT 1
  Call ${UN}PhDarkControl
  GetDlgItem $0 $HWNDPARENT 2
  Call ${UN}PhDarkControl
  GetDlgItem $0 $HWNDPARENT 3
  Call ${UN}PhDarkControl
  ; cabeçalho: título em Segoe UI Semibold, subtítulo em tom secundário
  GetDlgItem $0 $HWNDPARENT 1037
  CreateFont $1 "Segoe UI Semibold" 11 600
  SendMessage $0 ${WM_SETFONT} $1 0
  SetCtlColors $0 ${C_TEXT} ${C_BG}
  GetDlgItem $0 $HWNDPARENT 1038
  SetCtlColors $0 ${C_MUTED} ${C_BG}
  ; arte na escala do sistema
  InitPluginsDir
  System::Call 'user32::GetDC(p 0) p .r1'
  System::Call 'gdi32::GetDeviceCaps(p r1, i 88) i .r0'
  System::Call 'user32::ReleaseDC(p 0, p r1)'
  ${If} $0 < 109
    !insertmacro PH_ART_FILES "${UN}" 100
  ${ElseIf} $0 < 133
    !insertmacro PH_ART_FILES "${UN}" 125
  ${ElseIf} $0 < 157
    !insertmacro PH_ART_FILES "${UN}" 150
  ${ElseIf} $0 < 181
    !insertmacro PH_ART_FILES "${UN}" 175
  ${Else}
    !insertmacro PH_ART_FILES "${UN}" 200
  ${EndIf}
  GetDlgItem $0 $HWNDPARENT 1046
  StrCpy $1 "$PLUGINSDIR\ph-header.bmp"
  Call ${UN}PhSetImage
FunctionEnd

Function ${UN}DarkenPage
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $0
  FindWindow $R0 "#32770" "" $HWNDPARENT
  SetCtlColors $R0 "" ${C_BG}
  StrCpy $R1 0
  dark_loop:
    FindWindow $R1 "" "" $R0 $R1
    StrCmp $R1 0 dark_done
    System::Call 'user32::GetClassName(p R1, t .R2, i 64)'
    ${If} $R2 == "Static"
      SetCtlColors $R1 ${C_TEXT} ${C_BG}
    ${ElseIf} $R2 == "msctls_progress32"
      ; sem tema a barra aceita as cores: ouro sobre o campo escuro
      System::Call 'uxtheme::SetWindowTheme(p R1, w " ", w " ")'
      SendMessage $R1 0x0409 0 0x0079B8EE ; PBM_SETBARCOLOR (COLORREF de EEB879)
      SendMessage $R1 0x2001 0 0x00232D3B ; PBM_SETBKCOLOR (COLORREF de 3B2D23)
    ${ElseIf} $R2 == "Edit"
      SetCtlColors $R1 ${C_TEXT} ${C_FIELD}
      StrCpy $0 $R1
      Call ${UN}PhDarkControl
    ${ElseIf} $R2 == "Button"
      System::Call 'user32::GetWindowLong(p R1, i -16) i .R3'
      IntOp $R3 $R3 & 0xF
      ${If} $R3 == 7
        ; A moldura clássica destoa do tema escuro; o texto da página já descreve o campo.
        ShowWindow $R1 ${SW_HIDE}
      ${Else}
        StrCpy $0 $R1
        Call ${UN}PhDarkControl
      ${EndIf}
    ${EndIf}
    Goto dark_loop
  dark_done:
  Pop $0
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd
!macroend
!insertmacro DARK_THEME_FUNCTIONS ""
!insertmacro DARK_THEME_FUNCTIONS "un."

; Medidas na base 579×362 da arte, convertidas para o tamanho real da página.
; $R8/$R9 = largura/altura da página.
!macro PH_FULL_PAGE PAGE IMAGE BITMAPVAR FILE
  System::Call '*(i,i,i,i) p .r1'
  System::Call 'user32::GetClientRect(p ${PAGE}, p r1)'
  System::Call '*$1(i,i,i .R8,i .R9)'
  System::Free $1
  System::Call 'user32::GetWindowLong(p ${IMAGE}, i -16) i .r1'
  IntOp $1 $1 | 0x04000000 ; WS_CLIPSIBLINGS: a imagem não pinta por cima dos rótulos
  System::Call 'user32::SetWindowLong(p ${IMAGE}, i -16, i r1)'
  System::Call 'user32::SetWindowPos(p ${IMAGE}, p 1, i 0, i 0, i R8, i R9, i 0x10)'
  StrCpy $0 ${IMAGE}
  StrCpy $1 "${FILE}"
  Call PhSetImage
  StrCpy ${BITMAPVAR} $2
!macroend

; Posiciona um controle: x/y/largura/altura na base da arte.
!macro PH_PLACE CTRL X Y W H
  !insertmacro PH_SCALE $1 $R8 ${X} 579
  !insertmacro PH_SCALE $2 $R9 ${Y} 362
  !insertmacro PH_SCALE $3 $R8 ${W} 579
  !insertmacro PH_SCALE $4 $R9 ${H} 362
  System::Call 'user32::SetWindowPos(p ${CTRL}, p 0, i r1, i r2, i r3, i r4, i 0x14)'
!macroend

Var WebView2Version
Var QaInstall
Var WebView2Attempted
Var WebView2Busy

!include "installer-pages.nsh"

!macro PH_PROBE_WEBVIEW HIVE BASE
  ReadRegStr $WebView2Version ${HIVE} "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_CLIENT_GUID}" "pv"
  ${If} $WebView2Version != ""
    ${VersionCompare} $WebView2Version "0.0.0.0" $0
    ${If} $0 == 1
    ${AndIf} ${FileExists} "${BASE}\Microsoft\EdgeWebView\Application\$WebView2Version\msedgewebview2.exe"
      SetRegView 64
      Return
    ${EndIf}
  ${EndIf}
!macroend

Function CheckWebView2
  !ifdef PHANES_UI_TEST
    ; Estados reproduzíveis sem alterar o Registro ou baixar um componente na máquina de QA.
    StrCpy $WebView2Version ""
    ${If} ${FileExists} "$INSTDIR\qa-webview2-ready"
      StrCpy $WebView2Version "1.0.0.0"
    ${EndIf}
  !else
    ; Um registro antigo sem o executável Evergreen não libera o botão Abrir.
    SetRegView 32
    !insertmacro PH_PROBE_WEBVIEW HKLM "$PROGRAMFILES32"
    !insertmacro PH_PROBE_WEBVIEW HKCU "$LOCALAPPDATA"
    SetRegView 64
    !insertmacro PH_PROBE_WEBVIEW HKLM "$PROGRAMFILES64"
    !insertmacro PH_PROBE_WEBVIEW HKCU "$LOCALAPPDATA"
    StrCpy $WebView2Version ""
  !endif
FunctionEnd

Function InstallWebView2
  StrCpy $WebView2Attempted "1"
  ${If} $QaInstall == "1"
    Return
  ${EndIf}
  InitPluginsDir
  ; O mesmo passo baixa por HTTPS e confere a assinatura antes de entregar o EXE para execução.
  System::Call 'kernel32::SetEnvironmentVariableW(w "PHANES_WEBVIEW2_SETUP", w "$PLUGINSDIR\MicrosoftEdgeWebView2Setup.exe")'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Invoke-WebRequest -UseBasicParsing -Uri $\'${WEBVIEW2_BOOTSTRAPPER_URL}$\' -OutFile $$env:PHANES_WEBVIEW2_SETUP -TimeoutSec 45 -ErrorAction Stop; $$sig=Get-AuthenticodeSignature -LiteralPath $$env:PHANES_WEBVIEW2_SETUP; if ($$sig.Status -ne $\'Valid$\' -or $$sig.SignerCertificate.Subject -notmatch $\'(^|,\s*)CN=Microsoft Corporation(,|$$)$\') { exit 1 }"'
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariableW(w "PHANES_WEBVIEW2_SETUP", p 0)'
  ${If} $0 == 0
    nsExec::ExecToLog '"$PLUGINSDIR\MicrosoftEdgeWebView2Setup.exe" /silent /install'
    Pop $0
    DetailPrint "Instalador do WebView2 finalizou com código $0."
  ${Else}
    DetailPrint "Não foi possível baixar ou verificar a assinatura do instalador do WebView2."
  ${EndIf}
  Delete "$PLUGINSDIR\MicrosoftEdgeWebView2Setup.exe"
FunctionEnd

!macro STOP_APP IMAGE
  nsExec::Exec 'cmd /C tasklist /FI "IMAGENAME eq ${IMAGE}" /NH | find /I "${IMAGE}"'
  Pop $0
  ${If} $0 == 0
    ${IfNot} ${Silent}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "O ${PRODUCT_NAME} está aberto no momento.$\r$\nClique em OK para fechar o aplicativo e continuar a instalação." IDOK +2
      Abort
    ${EndIf}
    DetailPrint "Fechando o ${PRODUCT_NAME} em execução..."
    nsExec::Exec 'taskkill /F /T /IM "${IMAGE}"'
    Pop $1
    Sleep 800
  ${EndIf}
!macroend

Function StopRunningInstances
  !insertmacro STOP_APP "${PRODUCT_EXE}"
  ; versões anteriores ao nome Phanes
  !insertmacro STOP_APP "${LEGACY_NAME}.exe"

  nsExec::Exec 'cmd /C tasklist /FI "IMAGENAME eq creative-studio-mcp.exe" /NH | find /I "creative-studio-mcp.exe"'
  Pop $0
  ${If} $0 == 0
    DetailPrint "Encerrando processo creative-studio-mcp.exe..."
    nsExec::Exec 'taskkill /F /T /IM "creative-studio-mcp.exe"'
    Pop $1
    Sleep 400
  ${EndIf}
FunctionEnd

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "${PRODUCT_NAME} requer Windows 64-bit (x64)."
    Abort
  ${EndIf}
  SetRegView 64
  SetShellVarContext current
  ; Isolated clean-install validation: identical payload, without touching the
  ; user's running app, shortcuts or Add/Remove Programs registration.
  StrCpy $QaInstall "0"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/QA" $R1
  ${IfNot} ${Errors}
    StrCpy $QaInstall "1"
  ${EndIf}
  !ifdef PREVIEW_ONLY
    StrCpy $QaInstall "1"
  !endif
FunctionEnd

Section "Phanes" SecMain
  SectionIn RO

  Call CheckInstallFolder
  ${If} $0 != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$0"
    Abort
  ${EndIf}

  ${If} $QaInstall != "1"
  ${AndIf} ${Silent}
    Call CheckWebView2
    ${If} $WebView2Version == ""
      Call InstallWebView2
      Call CheckWebView2
      ${If} $WebView2Version == ""
        SetErrorLevel 10
        Quit
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $QaInstall != "1"
    Call StopRunningInstances
  ${EndIf}

  !ifdef PREVIEW_ONLY
    CreateDirectory "$INSTDIR"
    DetailPrint "Cópia simulada na prévia do instalador."
    Goto registration_done
  !endif

  ; Remove previous runtime directory cleanly on upgrade so stale files are not left behind
  ${If} ${FileExists} "$INSTDIR\runtime\*.*"
    DetailPrint "Atualizando runtime empacotado anterior..."
    RMDir /r "$INSTDIR\runtime"
  ${EndIf}

  SetOutPath "$INSTDIR"
  ; executável e desinstalador do nome anterior (atualização sobre Creative Studio)
  Delete "$INSTDIR\${LEGACY_NAME}.exe"
  Delete "$INSTDIR\Uninstall ${LEGACY_NAME}.exe"
  File "${RUNTIME_SOURCE}\${PRODUCT_EXE}"
  File "${RUNTIME_SOURCE}\creative-studio-mcp.exe"
  File "${RUNTIME_SOURCE}\creative-studio-sandbox.exe"

!ifndef PREVIEW_ONLY
  DetailPrint "Instalando runtime (editor, FFmpeg, Node.js e servidor MCP)..."
  SetOutPath "$INSTDIR\runtime"
  File /r "${RUNTIME_SOURCE}\runtime\*.*"
!endif

  WriteUninstaller "$INSTDIR\${UNINSTALL_EXE}"

  ${If} $QaInstall == "1"
    FileOpen $0 "$INSTDIR\qa-install.marker" w
    FileWrite $0 "Isolated payload validation; no user registration or shortcuts."
    FileClose $0
    Goto registration_done
  ${EndIf}

  ; Shortcuts (current user)
  SetShellVarContext current
  ; atalhos do nome anterior
  Delete "$SMPROGRAMS\${LEGACY_NAME}\${LEGACY_NAME}.lnk"
  Delete "$SMPROGRAMS\${LEGACY_NAME}\Desinstalar ${LEGACY_NAME}.lnk"
  RMDir "$SMPROGRAMS\${LEGACY_NAME}"
  Delete "$DESKTOP\${LEGACY_NAME}.lnk"
  CreateDirectory "$SMPROGRAMS\${PRODUCT_NAME}"
  CreateShortcut "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0
  CreateShortcut "$SMPROGRAMS\${PRODUCT_NAME}\Desinstalar ${PRODUCT_NAME}.lnk" "$INSTDIR\${UNINSTALL_EXE}" "" "$INSTDIR\${UNINSTALL_EXE}" 0
  CreateShortcut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0

  ; Add/Remove Programs (HKCU per-user)
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegStr HKCU "${PRODUCT_UNINST_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${PRODUCT_UNINST_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "${PRODUCT_UNINST_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKCU "${PRODUCT_UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${PRODUCT_UNINST_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALL_EXE}"'
  WriteRegStr HKCU "${PRODUCT_UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTALL_EXE}" /S'
  WriteRegStr HKCU "${PRODUCT_UNINST_KEY}" "DisplayIcon" "$INSTDIR\${PRODUCT_EXE},0"
  WriteRegDWORD HKCU "${PRODUCT_UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${PRODUCT_UNINST_KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${PRODUCT_UNINST_KEY}" "EstimatedSize" $0
  registration_done:
SectionEnd

Function CheckInstallFolder
  StrCpy $0 ""
  ${GetRoot} "$INSTDIR" $1
  ${If} $1 == ""
  ${OrIf} $INSTDIR == "$1"
  ${OrIf} $INSTDIR == "$1\"
    StrCpy $0 "Escolha uma pasta de instalação dentro de uma unidade."
    Return
  ${EndIf}
  ${DriveSpace} "$1" "/D=F /S=K" $2
  SectionGetSize ${SecMain} $3
  ${If} $2 < $3
    StrCpy $0 "Não há espaço suficiente na unidade. Escolha outra pasta de instalação."
  ${EndIf}
FunctionEnd

Function un.onInit
  SetRegView 64
  SetShellVarContext current
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  StrCpy $QaInstall "0"
  ${If} ${FileExists} "$INSTDIR\qa-install.marker"
    StrCpy $QaInstall "1"
    Goto uninstall_payload
  ${EndIf}

  nsExec::Exec 'taskkill /F /T /IM "${PRODUCT_EXE}"'
  Pop $0
  nsExec::Exec 'taskkill /F /T /IM "${LEGACY_NAME}.exe"'
  Pop $0
  nsExec::Exec 'taskkill /F /T /IM "creative-studio-mcp.exe"'
  Pop $0
  Sleep 500

  ; Remove shortcuts (nome atual e anterior)
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\Desinstalar ${PRODUCT_NAME}.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT_NAME}"
  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${LEGACY_NAME}\${LEGACY_NAME}.lnk"
  Delete "$SMPROGRAMS\${LEGACY_NAME}\Desinstalar ${LEGACY_NAME}.lnk"
  RMDir "$SMPROGRAMS\${LEGACY_NAME}"
  Delete "$DESKTOP\${LEGACY_NAME}.lnk"

  ; Remove installed binaries & runtime
  uninstall_payload:
  RMDir /r "$INSTDIR\runtime"
  Delete "$INSTDIR\${PRODUCT_EXE}"
  Delete "$INSTDIR\${LEGACY_NAME}.exe"
  Delete "$INSTDIR\creative-studio-mcp.exe"
  Delete "$INSTDIR\creative-studio-sandbox.exe"
  Delete "$INSTDIR\${UNINSTALL_EXE}"
  Delete "$INSTDIR\Uninstall ${LEGACY_NAME}.exe"
  Delete "$INSTDIR\qa-install.marker"
  RMDir "$INSTDIR"

  ; Remove ARP registration
  ${If} $QaInstall != "1"
    DeleteRegKey HKCU "${PRODUCT_UNINST_KEY}"
  ${EndIf}

  ; Preserve %LOCALAPPDATA%\CreativeStudio user projects & settings by default
  ${If} $QaInstall == "1"
    Goto uninstall_done
  ${EndIf}
  ${IfNot} ${Silent}
    ${If} ${FileExists} "$LOCALAPPDATA\CreativeStudio\*.*"
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Deseja também remover seus projetos, mídias, modelos Whisper e configurações locais em $LOCALAPPDATA\CreativeStudio?$\r$\n$\r$\nEscolha Não para preservar todos os seus dados (recomendado)." IDNO skip_appdata_wipe
      RMDir /r "$LOCALAPPDATA\CreativeStudio"
      skip_appdata_wipe:
    ${EndIf}
  ${EndIf}
  uninstall_done:
SectionEnd
