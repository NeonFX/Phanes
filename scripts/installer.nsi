; Phanes (antes Creative Studio) — Windows Installer (NSIS 3 / MUI2)
; Outputs: dist\Phanes Setup.exe
; Este arquivo é UTF-8 com BOM (necessário para os textos acentuados).
;
; Renomeação: a chave de desinstalação, a pasta de dados (%LOCALAPPDATA%\CreativeStudio) e os
; binários MCP/sandbox mantêm os nomes antigos — atualizar sobre uma instalação existente cai
; na mesma pasta (InstallDirRegKey) e as configurações MCP dos clientes continuam válidas.
; A seção principal remove o executável, o desinstalador e os atalhos com o nome antigo.
;
; Identidade visual: páginas de boas-vindas/conclusão e cabeçalho escuros com dourado,
; bitmaps próprios em scripts\installer-assets (gerados por generate.py) e páginas
; internas escurecidas via SetCtlColors. Os botões Avançar/Cancelar continuam sendo
; os controles nativos do Windows — limitação do NSIS sem plugins de terceiros.

Unicode true
SetCompressor zlib
ManifestDPIAware true

!ifndef PRODUCT_VERSION
  !define PRODUCT_VERSION "1.0.0"
!endif
!ifndef RUNTIME_SOURCE
  !define RUNTIME_SOURCE "..\build-runtime"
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

; Paleta (mesmos tons do aplicativo)
!define C_BG "151518"
!define C_FIELD "0F0F12"
!define C_TEXT "E9E8E4"
!define C_MUTED "9A9892"
!define C_ACCENT "EEB879"

!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

Name "${PRODUCT_NAME}"
!ifdef PREVIEW_ONLY
  ; Build de pré-visualização: mesmas telas, sem empacotar o runtime (apenas para revisar o visual).
  OutFile "..\dist\Phanes Setup (preview).exe"
!else
  OutFile "..\dist\Phanes Setup.exe"
!endif
InstallDir "$LOCALAPPDATA\Programs\Phanes"
InstallDirRegKey HKCU "${PRODUCT_UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
ShowInstDetails hide
ShowUnInstDetails hide
BrandingText "${PRODUCT_NAME} ${PRODUCT_VERSION}"

VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey "CompanyName" "${PRODUCT_PUBLISHER}"
VIAddVersionKey "FileDescription" "Instalador do ${PRODUCT_NAME}"
VIAddVersionKey "FileVersion" "${PRODUCT_VERSION}"
VIAddVersionKey "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey "LegalCopyright" "© ${PRODUCT_PUBLISHER}"

!if /FILEEXISTS "..\src-tauri\icons\icon.ico"
  !define MUI_ICON "..\src-tauri\icons\icon.ico"
  !define MUI_UNICON "..\src-tauri\icons\icon.ico"
!endif

; --- Identidade visual ---
!define MUI_BGCOLOR "${C_BG}"
!define MUI_TEXTCOLOR "${C_TEXT}"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "installer-assets\header.bmp"
!define MUI_HEADERIMAGE_UNBITMAP "installer-assets\header.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP "installer-assets\sidebar.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "installer-assets\sidebar.bmp"
!define MUI_INSTFILESPAGE_COLORS "${C_ACCENT} 0D0D0F"
!define MUI_INSTFILESPAGE_PROGRESSBAR "colored"
!define MUI_CUSTOMFUNCTION_GUIINIT DarkGuiInit
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.DarkGuiInit

!define MUI_ABORTWARNING
!define MUI_ABORTWARNING_TEXT "Deseja cancelar a instalação do ${PRODUCT_NAME}?"

; --- Textos ---
!define MUI_WELCOMEPAGE_TITLE "Bem-vindo ao ${PRODUCT_NAME}"
!define MUI_WELCOMEPAGE_TEXT "${PRODUCT_TAGLINE}.$\r$\n$\r$\nEste assistente instala a versão ${PRODUCT_VERSION} para o seu usuário do Windows, com editor, FFmpeg e servidor MCP já incluídos. Não é necessário ser administrador.$\r$\n$\r$\nSeus projetos e configurações existentes são preservados.$\r$\n$\r$\nClique em Próximo para continuar."
!define MUI_DIRECTORYPAGE_TEXT_TOP "O ${PRODUCT_NAME} será instalado na pasta abaixo. Para usar outro local, clique em Procurar."
!define MUI_FINISHPAGE_TITLE "${PRODUCT_NAME} está pronto"
!define MUI_FINISHPAGE_TEXT "A instalação foi concluída. Os atalhos foram criados no Menu Iniciar e na Área de Trabalho.$\r$\n$\r$\nNa primeira execução, o aplicativo guia você pela configuração de pastas, transcrição e integração MCP."
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Abrir o ${PRODUCT_NAME} agora"

!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_HEADER_TEXT "Local de instalação"
!define MUI_PAGE_HEADER_SUBTEXT "Escolha onde o ${PRODUCT_NAME} será instalado."
!define MUI_PAGE_CUSTOMFUNCTION_SHOW DarkenPage
!insertmacro MUI_PAGE_DIRECTORY
!define MUI_PAGE_HEADER_TEXT "Instalando"
!define MUI_PAGE_HEADER_SUBTEXT "Aguarde enquanto o ${PRODUCT_NAME} é instalado."
!define MUI_PAGE_CUSTOMFUNCTION_SHOW DarkenPage
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.DarkenPage
!insertmacro MUI_UNPAGE_CONFIRM
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.DarkenPage
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "PortugueseBR"
!insertmacro MUI_LANGUAGE "English"

; --- Tema escuro das páginas internas ---
; Percorre os controles da página atual e aplica a paleta; caixas de grupo são ocultadas.
!macro DARK_THEME_FUNCTIONS UN
Function ${UN}DarkGuiInit
  SetCtlColors $HWNDPARENT "" ${C_BG}
  GetDlgItem $0 $HWNDPARENT 1028
  SetCtlColors $0 ${C_MUTED} ${C_BG}
  ; 1256 é a cópia em relevo do texto de marca; oculta para o texto não ficar duplicado.
  GetDlgItem $0 $HWNDPARENT 1256
  ShowWindow $0 ${SW_HIDE}
FunctionEnd

Function ${UN}DarkenPage
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  FindWindow $R0 "#32770" "" $HWNDPARENT
  SetCtlColors $R0 "" ${C_BG}
  StrCpy $R1 0
  dark_loop:
    FindWindow $R1 "" "" $R0 $R1
    StrCmp $R1 0 dark_done
    System::Call 'user32::GetClassName(p R1, t .R2, i 64)'
    ${If} $R2 == "Static"
      SetCtlColors $R1 ${C_TEXT} ${C_BG}
    ${ElseIf} $R2 == "Edit"
      SetCtlColors $R1 ${C_TEXT} ${C_FIELD}
    ${ElseIf} $R2 == "Button"
      System::Call 'user32::GetWindowLong(p R1, i -16) i .R3'
      IntOp $R3 $R3 & 0xF
      ${If} $R3 == 7
        ; A moldura clássica destoa do tema escuro; o texto da página já descreve o campo.
        ShowWindow $R1 ${SW_HIDE}
      ${EndIf}
    ${EndIf}
    Goto dark_loop
  dark_done:
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd
!macroend
!insertmacro DARK_THEME_FUNCTIONS ""
!insertmacro DARK_THEME_FUNCTIONS "un."

Var WebView2Version
Var QaInstall

Function CheckWebView2
  StrCpy $WebView2Version ""

  ; 1. HKLM 32-bit / WOW6432Node (where Evergreen WebView2 normally registers)
  SetRegView 32
  ReadRegStr $WebView2Version HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_CLIENT_GUID}" "pv"
  ${If} $WebView2Version != ""
  ${AndIf} $WebView2Version != "0.0.0.0"
    SetRegView 64
    Return
  ${EndIf}

  ; 2. HKLM 64-bit
  SetRegView 64
  ReadRegStr $WebView2Version HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_CLIENT_GUID}" "pv"
  ${If} $WebView2Version != ""
  ${AndIf} $WebView2Version != "0.0.0.0"
    Return
  ${EndIf}

  ; 3. HKCU per-user WebView2
  ReadRegStr $WebView2Version HKCU "Software\Microsoft\EdgeUpdate\Clients\${WEBVIEW2_CLIENT_GUID}" "pv"
  ${If} $WebView2Version == "0.0.0.0"
    StrCpy $WebView2Version ""
  ${EndIf}
FunctionEnd

Function EnsureWebView2
  Call CheckWebView2
  ${If} $WebView2Version != ""
    DetailPrint "Microsoft Edge WebView2 Runtime detectado (v$WebView2Version)."
    Return
  ${EndIf}

  DetailPrint "Microsoft Edge WebView2 Runtime não encontrado; tentando instalador oficial..."
  ${IfNot} ${Silent}
    MessageBox MB_YESNO|MB_ICONINFORMATION "O Microsoft Edge WebView2 Runtime é necessário para a interface do ${PRODUCT_NAME}.$\r$\n$\r$\nDeseja baixar e instalar o WebView2 Runtime agora?" IDYES download_wv2
    DetailPrint "Instalação do WebView2 ignorada pelo usuário."
    Return
  ${EndIf}

download_wv2:
  NSISdl::download "${WEBVIEW2_BOOTSTRAPPER_URL}" "$TEMP\MicrosoftEdgeWebview2Setup.exe"
  Pop $0
  ${If} $0 == "success"
    DetailPrint "Executando MicrosoftEdgeWebview2Setup.exe..."
    nsExec::ExecToLog '"$TEMP\MicrosoftEdgeWebview2Setup.exe" /silent /install'
    Pop $1
    Delete "$TEMP\MicrosoftEdgeWebview2Setup.exe"
    DetailPrint "Instalador do WebView2 finalizou com código $1."
  ${Else}
    DetailPrint "Aviso: não foi possível baixar o WebView2 Runtime ($0). Baixe manualmente em https://developer.microsoft.com/en-us/microsoft-edge/webview2/"
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Não foi possível baixar o Microsoft Edge WebView2 Runtime ($0).$\r$\nInstale-o manualmente em: https://developer.microsoft.com/en-us/microsoft-edge/webview2/"
    ${EndIf}
  ${EndIf}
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
FunctionEnd

Section "Phanes" SecMain
  SectionIn RO

  ${If} $QaInstall != "1"
    Call StopRunningInstances
    Call EnsureWebView2
  ${EndIf}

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
