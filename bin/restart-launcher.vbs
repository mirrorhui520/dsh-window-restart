' Console-free entry point for the restart worker.
'
' WHY THIS FILE EXISTS
' The scheduled task used to run powershell.exe directly. powershell.exe is a
' CONSOLE subsystem binary, so its window is visible in the interactive session
' the task runs in — and the relaunched shell was its child, so closing that
' console also closed DeepSeek Harness.
'
' wscript.exe is a GUI subsystem host: it has no console window of its own, and
' `Run …, 0, …` starts PowerShell with SW_HIDE and no visible window. restart.ps1
' then launches the shell through explorer.exe, which detaches it from this whole
' process tree.

Option Explicit

Dim sh, fso, here, worker, command

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
worker = here & "restart.ps1"

If Not fso.FileExists(worker) Then WScript.Quit 2

command = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & worker & """"

' 0 = hidden window, True = wait for the worker to finish so the task ends cleanly.
sh.Run command, 0, True
