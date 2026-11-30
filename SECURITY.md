# Security policy

## Supported versions

Zorza.js has not had a stable release yet. Fixes go into `main` and into the latest version published on npm as `zorzajs`.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**, or go straight to <https://github.com/Arkazzae/zorza.js/security/advisories/new>.

Include:

- the version or commit you tested,
- what an attacker can do,
- the steps, file or small page that reproduces it,
- the browser and operating system.

Reports are acknowledged, and reporters are credited in the advisory unless they ask not to be.

## Scope

In scope:

- Hostile or malformed input that makes the engine or its tools crash, hang, exhaust memory or read outside the data it was given. This covers asset packs, glTF files passed to the pack tool, images and audio.
- Flaws in the bundled tools, such as the development server serving files outside its root.
- Anything in the published package that runs code a user did not ask for.

Out of scope: bugs in browsers, GPU drivers or operating systems. Report those to their vendors.
