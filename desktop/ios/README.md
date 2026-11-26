# My Assistants for iPhone

A native iOS app that opens the live assistant at
https://203-0-113-10.sslip.io in a full-screen window (WKWebView).

## Launch

On the iPhone, open **My Assistants** from the home screen. The first time you
use **Talk**, iOS will ask for microphone access — allow it.

This is a development build signed with the personal Apple team already on
this Mac. It is not an App Store install. The first launch may ask you to
trust the developer: go to **Settings → General → VPN & Device Management**,
select the developer, and tap **Trust**. Personal-team builds expire after
7 days and need to be reinstalled.

## Build / reinstall

Connect the iPhone with a cable, unlock it, then from the repo on this Mac:

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
./desktop/ios/build-and-install.sh
```

Requires full Xcode (not only Command Line Tools), a signed-in Apple ID with
a development team, Developer Mode enabled on the phone, and a trusted USB
pairing.

The app includes a native speech bridge for **Talk** and read-aloud (`SFSpeechRecognizer` + `AVSpeechSynthesizer`). The first time you use Talk, iOS will ask for the microphone and speech recognition. For a more natural voice, download a Premium voice in Settings → Accessibility → Spoken Content → Voices.

## Apple Watch

My Assistants supports the Apple Watch Series 9 on watchOS 27.2. From the repo
root, run `./scripts/release-assistant.sh` for server updates.
The command also installs the native apps when their sources change. Pass
`--install` to force a reinstall. If multiple watches are paired, set
`WATCH_DEVICE_ID` to the identifier shown in Xcode’s Devices and Simulators
window. Use a development
profile that includes the Watch. A profile provisioned only for the iPhone
cannot install the Watch app.

On the iPhone, open My Assistants and sign in. Open My Assistants on Apple
Watch, tap **Connect Watch**, and confirm on the phone. Once connected the
Watch reaches the same server over the internet. To revoke access, open both
apps, tap **Disconnect Watch**, and confirm. Pairing again also revokes the
previous Watch credential.
