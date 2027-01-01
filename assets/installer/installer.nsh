; Synapse installer branding, wired up by build.nsis.include in package.json.
;
; electron-builder emits this file in the generated script header (builder-debug.yml -> nsis.script),
; before MUI2.nsh and before the page macros in templates/nsis/assistedInstaller.nsh, so every
; !define below is already visible when MUI picks its defaults (MUI_DEFAULT only defines what is
; still undefined) and when the pages are declared.
;
; Deliberately no LangString overrides: makensis runs with -WX (nsis.warningsAsErrors defaults to
; true) and redefining one of electron-builder's strings emits warning 6030, which turns the whole
; build red. The install-scope page therefore keeps electron-builder's stock wording.

; ---- palette: straight from the app theme (src/renderer/App.css) -------------------------------
; MUI paints the header band and the Welcome/Finish page bodies with MUI_BGCOLOR, and the wizard
; bitmaps in this folder are painted with the same base, so the frames join without a seam.
!define MUI_BGCOLOR "181825"
!define MUI_TEXTCOLOR "cdd6f4"

; Header title/subtitle drawn directly on the dark header band instead of on an opaque rectangle.
!define MUI_HEADER_TRANSPARENT_TEXT

; electron-builder right-aligns the header art (MUI_HEADERIMAGE_RIGHT, NsisTarget.js). The MUI2
; default stretches the 150x57 bitmap across the whole header, which distorts the app mark, so ask
; for a height fit: the strip keeps its aspect and sits at the right edge.
; Only these four spellings are valid - anything else emits a warning (Interface.nsh:197) and -WX
; fails the build.
!define MUI_HEADERIMAGE_BITMAP_STRETCH "AspectFitHeight"

; The install-scope page (nsDialogs) and the Installing page keep the OS-light page body; MUI only
; paints the header band and the Welcome/Finish bodies with MUI_BGCOLOR. Rather than leave that as
; stock white, brand the light side as Catppuccin Latte "paper" with "ink" text, so the dark text
; reads as a deliberate paper panel under the dark header band.
!define SYNAPSE_PAPER "eff1f5"
!define SYNAPSE_INK "4c4f69"

; InstallFiles.nsh:27 feeds this to the built-in InstallColors command as "<bg> <fg>" (the stock
; default "FFFFFF 000000" shows that order). It repaints the Installing page's status label and
; details box; the page-area Space behind them gets the same paper tone from the SHOW hook below.
!define MUI_INSTFILESPAGE_COLORS "${SYNAPSE_PAPER} ${SYNAPSE_INK}"

; ---- pages ------------------------------------------------------------------------------------
; electron-builder's assisted flow declares no Welcome page; the hook at assistedInstaller.nsh:9 is
; the intended place to add one. The install-scope page (PAGE_INSTALL_MODE, assistedInstaller.nsh:19)
; follows it with "Only for me" already selected (build.nsis: perMachine false,
; selectPerMachineByDefault false), so nobody has to decide anything.
;
; MUI shares the welcome/finish defines between the installer and the uninstaller - both binaries are
; compiled from this same script, so a page define cannot be scoped to one of them. Split them with
; BUILD_UNINSTALLER instead (electron-builder compiles the uninstaller in its own pass, so a top-level
; !ifdef here sees the right value in each pass).
!ifdef BUILD_UNINSTALLER
  !define MUI_WELCOMEPAGE_TITLE "Uninstall Synapse"
  !define MUI_WELCOMEPAGE_TEXT "Synapse will be removed from this PC.$\r$\n$\r$\nYour models, profiles and settings are kept, so a later install picks up where you left off."
  !define MUI_FINISHPAGE_TITLE "Synapse removed"
  !define MUI_FINISHPAGE_TEXT "Your models, profiles and settings are still on disk.$\r$\n$\r$\nReinstalling Synapse reuses them."
!else
  !define MUI_WELCOMEPAGE_TITLE "Setup Synapse"
  !define MUI_WELCOMEPAGE_TEXT "Synapse is a local AI platform. Setup only places the application on this PC.$\r$\n$\r$\nBackends, Python, profiles and models are chosen inside the app, on first run."
  !define MUI_FINISHPAGE_TITLE "Synapse is ready"
  !define MUI_FINISHPAGE_TEXT "Launch Synapse to finish setup.$\r$\n$\r$\nOn first run it asks what you want to do, then installs the matching backend and profiles."
!endif

!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_WELCOME
!macroend

!define MUI_FINISHPAGE_LINK "About Synapse"
!define MUI_FINISHPAGE_LINK_LOCATION "https://github.com/dbyale/synapse"
!define MUI_FINISHPAGE_LINK_COLOR "89b4fa"

; ---- recolored page bodies ---------------------------------------------------------------------
; Both hooks only emit compile-time directives, and each page's SHOW slot is free (electron-builder
; reserves none of them; Pages.nsh:105-109 calls the named function and then !undef-s the define):
;
; * customInstallmode is inserted at multiUserUi.nsh:42, inside the install-scope page function,
;   before that page's SHOW hook compiles at multiUserUi.nsh:145 - by then every nsDialogs control
;   exists and nsDialogs::Show has not run yet. Guarded to the installer pass because the
;   uninstaller never gets the function below (its customPageAfterChangeDir hook does not exist).
; * customPageAfterChangeDir is inserted at assistedInstaller.nsh:44 - top level, only in the
;   installer pass, after PAGE_INSTALL_MODE (so the MultiUser.InstallModePage.* vars are declared)
;   and right before MUI_PAGE_INSTFILES.
;
; Radios keep their native dot; only their text/background repaint. This is the closest the stock
; MUI machinery gets to a themed page body without owner-drawn controls.
!macro customInstallmode
  !ifndef BUILD_UNINSTALLER
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW synapseScopePageColors
  !endif
!macroend

!macro customPageAfterChangeDir
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW synapseInstFilesColors

  Function synapseScopePageColors
    GetDlgItem $R0 $HWNDPARENT 1018 ; the page-area placeholder behind the nsDialogs window
    SetCtlColors $R0 "${SYNAPSE_INK}" "${SYNAPSE_PAPER}"
    SetCtlColors $MultiUser.InstallModePage "${SYNAPSE_INK}" "${SYNAPSE_PAPER}"
    SetCtlColors $MultiUser.InstallModePage.Text "${SYNAPSE_INK}" "${SYNAPSE_PAPER}"
    SetCtlColors $MultiUser.InstallModePage.AllUsers "${SYNAPSE_INK}" "${SYNAPSE_PAPER}"
    SetCtlColors $MultiUser.InstallModePage.CurrentUser "${SYNAPSE_INK}" "${SYNAPSE_PAPER}"
    SetCtlColors $RadioButtonLabel1 "${SYNAPSE_INK}" "${SYNAPSE_PAPER}"
  FunctionEnd

  Function synapseInstFilesColors
    GetDlgItem $R0 $HWNDPARENT 1018 ; same paper tone as MUI_INSTFILESPAGE_COLORS
    SetCtlColors $R0 "${SYNAPSE_INK}" "${SYNAPSE_PAPER}"
  FunctionEnd
!macroend
