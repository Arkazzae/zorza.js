# Security policy

## Supported versions

Zorza.js is pre-1.0, and 0.7.2 is the supported release. Security fixes land on `main` and in the latest `zorzajs` release on npm.

## Reporting a vulnerability

Do not open a public issue. Report vulnerabilities privately via GitHub Security Advisories:

<https://github.com/Arkazzae/zorza.js/security/advisories/new>

Include:

- The version or commit tested
- Impact (what an attacker can achieve)
- Reproduction steps, sample file, or minimal page
- Browser and operating system

Reports are acknowledged and credited in the advisory unless you request otherwise.

## Scope

**In scope:**

- Malformed or hostile input causing crashes, hangs, memory exhaustion, or out-of-bounds reads in the engine or CLI tools (`.bin` packs, glTF files, images, audio).
- Flaws in the bundled CLI tools (for example, `tools/serve.ts` serving files outside its root directory).
- Unexpected code execution inside the published npm package.

**Out of scope:**

- Bugs in browsers, WebGPU implementations, GPU drivers, or operating systems. Report those to their vendors.
