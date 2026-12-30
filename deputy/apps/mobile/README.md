# Deputy for Android

The Android client opens the same primary chat as the web app. It has no chat
picker, Hub, settings, push service or background agent. A proposal runs only
after an explicit selection and approval. Skipped T3 actions can carry short
feedback. Preferences and Hub excerpts have separate controls. Each excerpt
shows its source, project area, date, size and model before you choose.
**Allow excerpt** shares only that excerpt. It stays in the chat and can
be sent to models you choose later.

## Sign in

Install the signed arm64 APK on Android 7 or later. Open **Deputy** and tap
**Sign in with Railway**. The browser uses the same hosted Deputy login as
the web app, then returns to your chat automatically. Sign out in the app
or revoke the session in the dashboard.

The system browser keeps the web login. Each sign-in creates a fresh S256 PKCE
challenge and a state value. The app exchanges the browser's one-time return
code directly with the hosted service and persists only the limited chat
credential and expiry in Expo SecureStore. No owner token, model key or browser
cookie belongs in this project. API requests disable redirects and cookies.

## Development

Use the repository's Node version and install dependencies with `npm ci` in
`deputy/` and then separately in `deputy/apps/mobile/`. The agent and web
types are needed by the shared validation helpers during tests and type checking.
The hosted build does not depend on this package.

Before running or building the app, set `EXPO_PUBLIC_DEPUTY_ORIGIN` to the HTTPS
origin of your own Deputy service, without a trailing slash. Expo embeds this
public value in the app. Never include a key or any credentials. For example,

```sh
export EXPO_PUBLIC_DEPUTY_ORIGIN=https://deputy.example.org
```

Sign in again after changing deployments or upgrading from a build that stored
a session without its origin. Tests always use a synthetic deployment.

- `npm test` exercises the Eve client against synthetic event streams and mocked fetch.
- `npm run typecheck` checks the native code, shared decision types and tests.
- `npm run export` creates an Android Hermes bundle.
- `npm start` starts an Expo Go UI preview. Use an installed build to test
  the app-specific browser callback.

The client reattaches to the primary session every time it enters the foreground.
While open it reads from the last committed cursor with Eve's bounded
`follow: false` mode. Each read checks the phone grant again, about twice a
second during work and every five seconds when idle. Android stops these reads
in the background. Restarting the process restores the chat from the server.
Writes request a JSON delivery receipt and are never replayed automatically.

## Local release

Use JDK 21, `ANDROID_HOME`, platform tools, Android platforms 36 and 37.0,
build tools 36.0.0 and 37.0.0, NDK 27.1.12297006 and CMake 3.22.1.
The existing signing directory defaults to `~/.config/deputy/android`. Keep it
private and backed up to retain the ability to update installed copies.
`DEPUTY_ANDROID_SIGNING_DIR` can select an existing private directory containing
`deputy.p12` (alias `deputy`) and `deputy.pass`. Never commit these files.

Run `npm run apk` from this directory. The script generates the managed Android
project, builds locally, replaces the development signature and verifies the
release. Install only the resulting
`android/app/build/outputs/apk/release/Deputy-Android.apk`.
