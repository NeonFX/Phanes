; Páginas do instalador. O fluxo e a cópia continuam sob controle do NSIS.
Var FolderField
Var FolderLabel
Var PrimaryImage
Var SecondaryImage
Var RetryImage
Var ProgressImage
Var ProgressDetailsImage
Var FinishOpenButton
Var FinishRetryButton

!macro PH_CONTROL KIND HANDLE TEXT X Y W H
  ${NSD_Create${KIND}} 0 0 1 1 "${TEXT}"
  Pop ${HANDLE}
  !insertmacro PH_PLACE ${HANDLE} ${X} ${Y} ${W} ${H}
!macroend

; Recorta o aro do tema do Windows. A área interna ainda pertence ao controle nativo.
!macro PH_CLIP_FRAME HANDLE RIGHT BOTTOM INSET
  IntOp $4 ${RIGHT} - ${INSET}
  IntOp $5 ${BOTTOM} - ${INSET}
  System::Call 'gdi32::CreateRectRgn(i ${INSET}, i ${INSET}, i r4, i r5) p .r4'
  System::Call 'user32::SetWindowRgn(p ${HANDLE}, p r4, i 1) i .r5'
  ${If} $5 == 0
    System::Call 'gdi32::DeleteObject(p r4)'
  ${EndIf}
!macroend

!macro PH_ACTION HANDLE NAME IMAGE
  System::Call 'user32::GetWindowLong(p ${HANDLE}, i -16) i .r1'
  IntOp $1 $1 | 0x80 ; BS_BITMAP, mantém o botão e seu nome acessíveis
  System::Call 'user32::SetWindowLong(p ${HANDLE}, i -16, i r1)'
  System::Call '*(i,i,i,i) p .r5'
  System::Call 'user32::GetClientRect(p ${HANDLE}, p r5)'
  System::Call '*$5(i,i,i .r2,i .r3)'
  System::Free $5
  !insertmacro PH_CLIP_FRAME ${HANDLE} $2 $3 2
  ; Mantém o bitmap centralizado no botão Win32 sem mostrar o aro externo.
  IntOp $2 $2 - 4
  IntOp $3 $3 - 4
  System::Call 'user32::LoadImageW(p 0, w "$PLUGINSDIR\ph-${NAME}-action.bmp", i 0, i r2, i r3, i 0x10) p .r1'
  ${If} $1 P<> 0
    SendMessage ${HANDLE} 0x00F7 0 $1 ; BM_SETIMAGE / IMAGE_BITMAP
    ${If} ${IMAGE} P<> 0
      ${NSD_FreeImage} ${IMAGE}
    ${EndIf}
    StrCpy ${IMAGE} $1
  ${EndIf}
!macroend

Function FreePrimaryImage
  ${If} $PrimaryImage P<> 0
    ${NSD_FreeImage} $PrimaryImage
    StrCpy $PrimaryImage 0
  ${EndIf}
  ${If} $SecondaryImage P<> 0
    ${NSD_FreeImage} $SecondaryImage
    StrCpy $SecondaryImage 0
  ${EndIf}
  ${If} $RetryImage P<> 0
    ${NSD_FreeImage} $RetryImage
    StrCpy $RetryImage 0
  ${EndIf}
FunctionEnd

Function HideWizardNavigation
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
FunctionEnd

Function AdvanceInstaller
  System::Call 'user32::PostMessageW(p $HWNDPARENT, i ${WM_COMMAND}, p 1, p 0)'
FunctionEnd

Function ChooseInstallFolder
  Pop $0
  nsDialogs::SelectFolderDialog "Escolha onde instalar o Phanes" "$INSTDIR"
  Pop $0
  ${If} $0 == "error"
    Return
  ${EndIf}
  GetFullPathName $0 "$0"
  ${GetFileName} "$0" $1
  ${If} $1 != "Phanes"
  ${AndIfNot} ${FileExists} "$0\${UNINSTALL_EXE}"
  ${AndIfNot} ${FileExists} "$0\Uninstall ${LEGACY_NAME}.exe"
    StrCpy $0 "$0\Phanes"
  ${EndIf}
  GetFullPathName $INSTDIR "$0"
  ${NSD_SetText} $FolderField "$INSTDIR"
FunctionEnd

Function BeginInstall
  Pop $0
  Call CheckInstallFolder
  ${If} $0 != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$0"
    Return
  ${EndIf}
  Call AdvanceInstaller
FunctionEnd

Function WelcomeShow
  !insertmacro PH_FULL_PAGE $mui.WelcomePage $mui.WelcomePage.Image $mui.WelcomePage.Image.Bitmap "$PLUGINSDIR\ph-welcome.bmp"
  Call HideWizardNavigation
  ShowWindow $mui.WelcomePage.Title ${SW_HIDE}
  !insertmacro PH_PLACE $mui.WelcomePage.Text 34 153 255 53
  SetCtlColors $mui.WelcomePage.Text ${C_TEXT} ${C_BG}

  !insertmacro PH_CONTROL Label $FolderLabel "Pasta de instalação" 34 218 220 18
  SetCtlColors $FolderLabel ${C_MUTED} ${C_BG}
  !insertmacro PH_CONTROL Label $R5 "" 34 241 210 22
  SetCtlColors $R5 "" ${C_EDGE}
  !insertmacro PH_CONTROL Text $FolderField "$INSTDIR" 35 242 208 20
  System::Call 'user32::GetWindowLongW(p $FolderField, i -20) i .r1'
  IntOp $1 $1 & 0xFFFDFCFF ; remove WS_EX_WINDOWEDGE, WS_EX_CLIENTEDGE e WS_EX_STATICEDGE
  System::Call 'user32::SetWindowLongW(p $FolderField, i -20, i r1)'
  System::Call 'user32::SetWindowPos(p $FolderField, p 0, i 0, i 0, i 0, i 0, i 0x37)'
  !insertmacro PH_SCALE $1 $R8 6 579
  IntOp $2 $1 << 16
  IntOp $2 $2 | $1
  SendMessage $FolderField ${EM_SETMARGINS} 3 $2
  SendMessage $FolderField ${EM_SETREADONLY} 1 0
  SetCtlColors $FolderField ${C_TEXT} ${C_FIELD}
  !insertmacro PH_CONTROL Button $R6 "Alterar" 251 238 55 27
  !insertmacro PH_ACTION $R6 folder $SecondaryImage
  ${NSD_OnClick} $R6 ChooseInstallFolder
  !insertmacro PH_CONTROL Button $R7 "Instalar Phanes" 34 290 158 40
  !insertmacro PH_ACTION $R7 install $PrimaryImage
  ${NSD_OnClick} $R7 BeginInstall
  System::Call 'user32::SetWindowPos(p $mui.WelcomePage.Image, p 1, i 0, i 0, i 0, i 0, i 0x13)'
  System::Call 'user32::SetWindowPos(p $mui.WelcomePage.Text, p 0, i 0, i 0, i 0, i 0, i 0x13)'
  System::Call 'user32::SetWindowPos(p $FolderLabel, p 0, i 0, i 0, i 0, i 0, i 0x13)'
  System::Call 'user32::SetWindowPos(p $FolderField, p 0, i 0, i 0, i 0, i 0, i 0x13)'
  System::Call 'user32::RedrawWindow(p $mui.WelcomePage, p 0, p 0, i 0x0185)'
  System::Call 'user32::SetFocus(p R7)'
FunctionEnd

Function ProgressShow
  Call DarkenPage
  Call HideWizardNavigation
  GetDlgItem $0 $HWNDPARENT 1037
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1038
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1046
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1036
  ShowWindow $0 ${SW_HIDE}

  System::Call '*(i,i,i,i) p .r1'
  System::Call 'user32::GetClientRect(p $HWNDPARENT, p r1)'
  System::Call '*$1(i,i,i .R8,i .R9)'
  System::Free $1
  ; Deixa o rodapé padrão livre para o NSIS exibir Cancelar se a cópia for interrompida.
  !insertmacro PH_SCALE $R9 $R9 9 10
  System::Call 'user32::SetWindowPos(p $mui.InstFilesPage, p 0, i 0, i 0, i R8, i R9, i 0x14)'
  System::Call 'user32::CreateWindowExW(i 0, w "Static", w "", i 0x5400000e, i 0, i 0, i R8, i R9, p $mui.InstFilesPage, p 0, p 0, p 0) p .R7'
  ${If} $R7 P<> 0
    System::Call 'user32::SetWindowPos(p R7, p 1, i 0, i 0, i R8, i R9, i 0x10)'
    StrCpy $0 $R7
    StrCpy $1 "$PLUGINSDIR\ph-progress.bmp"
    Call PhSetImage
    StrCpy $ProgressImage $2
  ${EndIf}
  ; O status padrão mostra a porcentagem do arquivo atual, que pode divergir da barra geral.
  ; Mantém os nomes de arquivos no log e mostra uma descrição estável na tela principal.
  ShowWindow $mui.InstFilesPage.Text ${SW_HIDE}
  System::Call 'user32::CreateWindowExW(i 0, w "Static", w "Copiando os arquivos do Phanes e preparando o editor.", i 0x54000000, i 0, i 0, i 0, i 0, p $mui.InstFilesPage, p 0, p 0, p 0) p .R7'
  !insertmacro PH_PLACE $R7 34 153 260 55
  SendMessage $mui.InstFilesPage.Text ${WM_GETFONT} 0 0 $0
  SendMessage $R7 ${WM_SETFONT} $0 1
  SetCtlColors $R7 ${C_TEXT} ${C_BG}
  System::Call 'user32::SetWindowPos(p R7, p 0, i 0, i 0, i 0, i 0, i 0x13)'
  System::Call 'user32::RedrawWindow(p $mui.InstFilesPage, p 0, p 0, i 0x0185)'
  ; 1004 é a própria barra atualizada pelo NSIS ao extrair o payload.
  !insertmacro PH_PLACE $mui.InstFilesPage.ProgressBar 34 217 264 12
  System::Call '*(i,i,i,i) p .r1'
  System::Call 'user32::GetWindowRect(p $mui.InstFilesPage.ProgressBar, p r1)'
  System::Call '*$1(i .r0,i .r4,i .r2,i .r3)'
  System::Free $1
  IntOp $2 $2 - $0
  IntOp $3 $3 - $4
  !insertmacro PH_CLIP_FRAME $mui.InstFilesPage.ProgressBar $2 $3 1
  !insertmacro PH_PLACE $mui.InstFilesPage.ShowLogButton 34 250 113 25
  !insertmacro PH_ACTION $mui.InstFilesPage.ShowLogButton details $ProgressDetailsImage
  !insertmacro PH_PLACE $mui.InstFilesPage.Log 34 253 268 95
  StrCpy $0 $mui.InstFilesPage.Log
  Call PhDarkControl
  SendMessage $mui.InstFilesPage.Log 0x1001 0 ${CR_BG} ; LVM_SETBKCOLOR
  SendMessage $mui.InstFilesPage.Log 0x1026 0 ${CR_BG} ; LVM_SETTEXTBKCOLOR
  SendMessage $mui.InstFilesPage.Log 0x1024 0 ${CR_TEXT} ; LVM_SETTEXTCOLOR
FunctionEnd

Function FreeProgressImage
  ${If} $ProgressImage P<> 0
    ${NSD_FreeImage} $ProgressImage
    StrCpy $ProgressImage 0
  ${EndIf}
  ${If} $ProgressDetailsImage P<> 0
    ${NSD_FreeImage} $ProgressDetailsImage
    StrCpy $ProgressDetailsImage 0
  ${EndIf}
FunctionEnd

Function UpdateFinishPage
  Call CheckWebView2
  ${If} $WebView2Version == ""
    ${NSD_SetText} $mui.FinishPage.Text "Os arquivos do Phanes foram instalados.$\r$\nPrepare o WebView2 para abrir o aplicativo."
    ${If} $WebView2Attempted == "1"
      ${NSD_SetText} $FinishRetryButton "Tentar novamente"
      !insertmacro PH_ACTION $FinishRetryButton retry $RetryImage
    ${EndIf}
    EnableWindow $FinishOpenButton 0
    ShowWindow $FinishRetryButton ${SW_SHOW}
    !insertmacro PH_FULL_PAGE $mui.FinishPage $mui.FinishPage.Image $mui.FinishPage.Image.Bitmap "$PLUGINSDIR\ph-webview.bmp"
    System::Call 'user32::SetFocus(p $FinishRetryButton)'
  ${Else}
    ${NSD_SetText} $mui.FinishPage.Text "O Phanes está pronto para abrir."
    ShowWindow $FinishRetryButton ${SW_HIDE}
    EnableWindow $FinishOpenButton 1
    !insertmacro PH_FULL_PAGE $mui.FinishPage $mui.FinishPage.Image $mui.FinishPage.Image.Bitmap "$PLUGINSDIR\ph-finish.bmp"
    System::Call 'user32::SetFocus(p $FinishOpenButton)'
  ${EndIf}
  System::Call 'user32::SetWindowPos(p $mui.FinishPage.Text, p 0, i 0, i 0, i 0, i 0, i 0x13)'
  System::Call 'user32::RedrawWindow(p $mui.FinishPage, p 0, p 0, i 0x0185)'
FunctionEnd

Function RetryWebView2
  Pop $0
  Call CheckWebView2
  ${If} $WebView2Version == ""
    StrCpy $WebView2Busy "1"
    ${NSD_SetText} $mui.FinishPage.Text "Preparando o WebView2. Aguarde a instalação do componente da Microsoft."
    EnableWindow $FinishRetryButton 0
    System::Call 'user32::UpdateWindow(p $mui.FinishPage.Text)'
    Call InstallWebView2
    StrCpy $WebView2Busy "0"
    EnableWindow $FinishRetryButton 1
  ${EndIf}
  Call UpdateFinishPage
FunctionEnd

Function OpenPhanes
  Pop $0
  Call CheckWebView2
  ${If} $WebView2Version == ""
    Call UpdateFinishPage
    Return
  ${EndIf}
  ${If} $QaInstall != "1"
    ClearErrors
    ExecShell "open" "$INSTDIR\${PRODUCT_EXE}"
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Não foi possível abrir o Phanes. Abra pelo Menu Iniciar."
      Return
    ${EndIf}
  ${EndIf}
  Call AdvanceInstaller
FunctionEnd

Function CloseFinish
  Pop $0
  ${If} $WebView2Busy != "1"
    Call AdvanceInstaller
  ${EndIf}
FunctionEnd

Function GuardInstallerClose
  ${If} $WebView2Busy == "1"
    Abort
  ${EndIf}
FunctionEnd

Function FinishShow
  !insertmacro PH_FULL_PAGE $mui.FinishPage $mui.FinishPage.Image $mui.FinishPage.Image.Bitmap "$PLUGINSDIR\ph-finish.bmp"
  Call HideWizardNavigation
  ShowWindow $mui.FinishPage.Title ${SW_HIDE}
  !insertmacro PH_PLACE $mui.FinishPage.Text 34 153 266 64
  SetCtlColors $mui.FinishPage.Text ${C_TEXT} ${C_BG}
  !insertmacro PH_CONTROL Button $FinishRetryButton "Instalar WebView2" 34 221 143 30
  !insertmacro PH_ACTION $FinishRetryButton prepare $RetryImage
  ${NSD_OnClick} $FinishRetryButton RetryWebView2
  !insertmacro PH_CONTROL Button $FinishOpenButton "Abrir Phanes" 34 290 158 40
  !insertmacro PH_ACTION $FinishOpenButton open $PrimaryImage
  ${NSD_OnClick} $FinishOpenButton OpenPhanes
  !insertmacro PH_CONTROL Button $R6 "Fechar" 206 293 70 33
  !insertmacro PH_ACTION $R6 close $SecondaryImage
  ${NSD_OnClick} $R6 CloseFinish
  Call UpdateFinishPage
FunctionEnd
