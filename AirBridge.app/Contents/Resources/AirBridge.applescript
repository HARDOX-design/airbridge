on launchAirBridge(extraArgs)
	set bundlePath to POSIX path of (path to me)
	set launcherPath to bundlePath & "Contents/MacOS/AirBridge"
	do shell script (quoted form of launcherPath) & extraArgs
end launchAirBridge

on run
	my launchAirBridge("")
end run

on reopen
	my launchAirBridge("")
end reopen

on open droppedItems
	set argString to ""
	repeat with itemRef in droppedItems
		set argString to argString & " " & quoted form of (POSIX path of itemRef)
	end repeat
	my launchAirBridge(argString)
end open

on sendToAirBridge(theWindow, userData, errorString)
	try
		set sharedText to userData as text
		if sharedText is not "" then
			my launchAirBridge(" --clipboard-text " & quoted form of sharedText)
		else
			my launchAirBridge("")
		end if
	on error
		my launchAirBridge("")
	end try
end sendToAirBridge
