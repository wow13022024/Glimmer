tell application "Finder"
    tell disk "Glimmer"
        open
        delay 0.6
        set w to container window
        set current view of w to icon view
        set toolbar visible of w to false
        set statusbar visible of w to false
        set pathbar visible of w to false
        set bounds of w to {320, 200, 800, 560}
        set opt to icon view options of w
        set arrangement of opt to not arranged
        set icon size of opt to 80
        set text size of opt to 12
        set shows item info of opt to false
        set background picture of opt to file "Glimmer.app:Contents:Resources:Installer.tiff"
        set position of item "Glimmer.app" to {123, 155}
        set position of item "应用程序" to {357, 155}
        update without registering applications
        delay 1
        return {id of w, bounds of w, position of item "Glimmer.app", position of item "应用程序"}
    end tell
end tell
