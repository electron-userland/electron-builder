"use strict"

const { app } = require("electron")

// the installs only check where the app lands, they never start it
app.whenReady().then(() => app.quit())
