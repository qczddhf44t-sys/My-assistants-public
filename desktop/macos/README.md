# My Assistants for Mac

A small native macOS app that opens the assistant in its own window (WKWebView).
By default it loads the local server on this Mac at http://127.0.0.1:8787.

## Launch

Open **My Assistants** from Applications, Spotlight, or the Dock.

The first time you tap **Talk**, macOS will ask for microphone and speech
recognition access. Grant both so live conversation can listen and reply with
the highest-quality built-in voice. Sign-in cookies are stored on this Mac, so
you stay signed in across launches. Links to other websites open in Safari.

## Build / reinstall

From the repo, on this Mac:

```sh
./desktop/macos/build.sh
```

The app is installed to `/Applications/My Assistants.app` when that folder is
writable, otherwise to `~/Applications/My Assistants.app`. It is ad-hoc signed.

## Server

By default the app loads the assistant running on this Mac (`http://127.0.0.1:8787`), which can use the real screen, shell and files when `COMPUTER_PROVIDER=host-macos`. Use the **Server** menu to switch back to the Oracle cloud server (`https://203-0-113-10.sslip.io`). The cloud server is a Linux VM and cannot control this Mac.


Start the local backend first with `npm run local` or `npm run local:background` from the assistant project that has the macOS host bridge.
