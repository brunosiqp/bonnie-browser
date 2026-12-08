; Removes the per-user browser registration written by the application at start-up.
!macro customUnInstall
  DeleteRegKey HKCU "Software\Clients\StartMenuInternet\Bonnie"
  DeleteRegKey HKCU "Software\Classes\BonnieHTML"
  DeleteRegValue HKCU "Software\RegisteredApplications" "Bonnie"
!macroend