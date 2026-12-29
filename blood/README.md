# Flowmo 2.0

A Mac app, written in [Blood](https://github.com/anomalyco/blood), that hides the apps you chose
while you focus. It is an early build beside the Swift Flowmo, with its own app id
(`app.flowmo.two`) and its own folder (`~/Library/Application Support/Flowmo 2`). It never reads or
changes the first Flowmo's data.

It needs an Apple Silicon Mac with macOS 15 or later, and Blood 0.0.26 exactly. Blood is pre-alpha,
so a newer version may not build this.

```sh
blood check
blood test
./bundle.sh          # builds dist/Flowmo 2.app, signed for this Mac only
```

`flowmo.preview.main` draws any screen without a session, and `flowmo.smoke.main` presses the real
app's buttons while it opens Calculator and TextEdit. The smoke test takes over the screen for
half a minute and needs `FLOWMO2_HOME` set to a throwaway folder. Leave the mouse and keyboard
alone while it runs.

## How it fits together

- `engine.blood` holds the session rules. It must pass `contract/session-loop.json`.
- `guard.blood` decides what to hide and when to ask. It is pure, so tests play whole scenes of
  stubborn, slow and self-reopening apps against it.
- `desk.blood` is everything Flowmo asks of a computer. `mac.blood` answers it with AppKit.
- `app.blood` joins them, `views.blood` draws, and `store.blood` saves.

## Limits

- An app you chose can flash before it is hidden, and hiding doesn't stop its sound or its
  notifications.
- It can't block single websites. Choose the whole browser instead.
- If an app refuses to hide for 12 seconds, Flowmo gives up and lets it stay.
- There is no menu bar item, Mini window, tutorial, reminder or import from the first Flowmo yet.
