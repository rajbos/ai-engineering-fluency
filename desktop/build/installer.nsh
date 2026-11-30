; Custom NSIS include, picked up by electron-builder from build/installer.nsh.
;
; electron-builder's NSIS templates do not mark the installer as DPI-aware, so
; Windows treats it as a 96-DPI app and bitmap-stretches the whole window on
; scaled (125%+) displays, which makes it blurry. ManifestDPIAware writes
; <dpiAware>true</dpiAware> into the installer and uninstaller manifests so
; Windows renders their text and controls at the display's real DPI.
ManifestDPIAware true
