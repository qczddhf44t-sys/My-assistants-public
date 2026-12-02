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

By default the app loads the assistant running on this Mac (`http://127.0.0.1:8787`), which can use the real screen, shell and files when `COMPUTER_PROVIDER=host-macos`. Use the **Server** menu to switch back to the Oracle cloud server (`https://YOUR_SERVER_HOST`). The cloud server is a Linux VM and cannot control this Mac.


Start the local backend first with `npm run local` or `npm run local:background` from the assistant project that has the macOS host bridge.

## Background Mac control

Install the standalone [Cua Driver](https://github.com/trycua/cua/tree/main/libs/cua-driver) in `/Applications`. Open its permission guide with `/Applications/CuaDriver.app/Contents/MacOS/cua-driver permissions grant` and enable Accessibility and Screen Recording for **CuaDriver**.

Use a My Assistants Mac build and backend that both support Cua Driver. Pair the Mac with that backend and enable **Mac access** in the chat composer. Allow screen viewing, app launching, mouse, and keyboard as needed. If the requested app is closed, the assistant can launch it in the background and continue when a window is available. Some apps open without a document window. **Emergency stop** disconnects the background session.
