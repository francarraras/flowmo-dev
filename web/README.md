# Flowmo in the browser

The Flowmo loop in one page: intention, Prepare, open-ended Focus, earned Break, Reflection, and the next step. No account, no build step, no dependencies.

```sh
python3 -m http.server 8000 -d web   # then open http://localhost:8000
cd web && node --test
```

- `engine.js` holds the session rules, ported from `FlowmoCore`. It has no clock, storage, or page access.
- `contract/session-loop.json` holds the scenarios that both `engine.js` and `FlowmoCore` must pass (`SessionContractTests.swift`). To replace the engine with one written in another language, make it pass these first.
- `app.js` owns the page, local storage, and sound.

## Behavior that differs from the native apps

- Closing or reloading the page freezes the session at that moment. Returning shows Continue and Restart.
- One tab owns the session. A second tab waits until the first one closes.
- There is no Focus Guard, notification, sync, or import. Sound needs one click or key press first, and browsers may delay it by up to a minute in a background tab.
