# Replaces ${StdUtils.GetParameter} and ${StdUtils.TestParameter} of StdUtils.nsh with code that does not call the StdUtils plugin.
#
# StdUtils 1.14 takes the argument list from the C runtime for GetParameter, TestParameter, ParameterStr and ParameterCnt, and frees it
# when NSIS unloads the plugin on exit. The C runtime owns that memory: where Windows ends a process on heap corruption, the installer
# or uninstaller dies with 0xC0000374 (-1073740940) after its work is done (#10721).
#
# Include after StdUtils.nsh. NsisTarget does so at the top of every script, so the templates and custom scripts that use the two
# macros need no change. Not replaced: ${StdUtils.ParameterStr}, ${StdUtils.ParameterCnt} and direct calls of the four plugin
# functions (StdUtils::TestParameter and so on). They still free the argument list on exit.
#
# Windows splits the command line (CommandLineToArgvW), the script compares the arguments. Differences from the plugin:
# - nothing is trimmed: the plugin removes white space and control characters around NAME, before an argument and around the result
# - NAME is not validated: the plugin finds nothing for a NAME that starts with a slash, a backslash or a hyphen, or that contains = or
#   white space
# - NAME is compared with StrCmp (lstrcmpi, which follows the user's locale): the plugin ignores the case of A to Z only
# - two double quotes in a row inside a quoted argument are read the way CommandLineToArgvW reads them
# - an argument is cut at NSIS_MAX_STRLEN - 1 characters
# A macro expands to more instructions than the plugin call did, so a relative jump (+N) must not cross it.

!ifndef ___COMMAND_LINE_PARAMETERS__NSH___
!define ___COMMAND_LINE_PARAMETERS__NSH___

!ifmacrondef _StdU_GetParameter
  !error "commandLineParameters.nsh replaces macros of StdUtils.nsh: include StdUtils.nsh first"
!endif

!include Util.nsh

# In: NAME, then DEFAULT on the stack. Out: "1" and the value of the first argument /NAME, --NAME, /NAME=VALUE or --NAME=VALUE (the
# value is empty without =), or "0" and DEFAULT. NAME is compared without regard to case. Keeps $0 to $6, the error flag and the rest
# of the stack.
# $0 NAME, $1 DEFAULT and then the result, $2 argv, $3 argc, $4 index of the argument ("" once NAME is found), $5 the argument, $6 scratch
!macro _FindCommandLineParameter_
  Exch $1
  Exch
  Exch $0
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  StrCpy $4 0
  StrCpy $2 0
  StrCmp $0 "" _findCommandLineParameter_done
  System::Call 'kernel32::GetCommandLineW() p .r2'
  # CommandLineToArgvW returns one block with the pointers and the strings, freed with LocalFree below. If System cannot make a call,
  # it stores "error" in $2, which IntCmp reads as 0
  System::Call 'shell32::CommandLineToArgvW(p r2, *i .r3) p .r2'
  IntCmp $2 0 _findCommandLineParameter_done
  _findCommandLineParameter_next:
    IntOp $4 $4 + 1
    IntCmp $4 $3 _findCommandLineParameter_free 0 _findCommandLineParameter_free
    IntOp $5 $4 * ${NSIS_PTR_SIZE}
    IntOp $5 $2 + $5
    System::Call '*$5(p .r6)'
    System::Call 'kernel32::lstrcpynW(w .r5, p r6, i ${NSIS_MAX_STRLEN})'
    StrCpy $6 $5 1
    StrCmp $6 "/" 0 +3
      StrCpy $5 $5 "" 1
      Goto _findCommandLineParameter_name
    StrCpy $6 $5 2
    StrCmp $6 "--" 0 _findCommandLineParameter_next
    StrCpy $5 $5 "" 2
  _findCommandLineParameter_name:
    StrLen $6 $0
    StrCpy $6 $5 $6
    StrCmp $6 $0 0 _findCommandLineParameter_next
    StrLen $6 $0
    StrCpy $5 $5 "" $6
    StrCmp $5 "" _findCommandLineParameter_found
    StrCpy $6 $5 1
    StrCmp $6 "=" 0 _findCommandLineParameter_next
    StrCpy $5 $5 "" 1
  _findCommandLineParameter_found:
    StrCpy $1 "1$5"
    StrCpy $4 ""
  _findCommandLineParameter_free:
    System::Call 'kernel32::LocalFree(p r2)'
  _findCommandLineParameter_done:
    StrCmp $4 "" +2
    StrCpy $1 "0$1"
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $0
  Exch $1
!macroend

!macroundef _StdU_GetParameter
!macro _StdU_GetParameter out name default
  Push `${name}`
  Push `${default}`
  ${CallArtificialFunction} _FindCommandLineParameter_
  Pop ${out}
  StrCpy ${out} ${out} "" 1
!macroend

!macroundef _StdU_TestParameter
!macro _StdU_TestParameter out name
  Push `${name}`
  Push ""
  ${CallArtificialFunction} _FindCommandLineParameter_
  Pop ${out}
  StrCpy ${out} ${out} 1
  StrCmp ${out} 1 0 +3
    StrCpy ${out} "true"
    Goto +2
    StrCpy ${out} "false"
!macroend

!endif # ___COMMAND_LINE_PARAMETERS__NSH___
