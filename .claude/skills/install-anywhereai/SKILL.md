---
name: install-anywhereai
description: Install and configure AnywhereAI for the user. ALWAYS confirms whether they want Full Local Mode or Remote 24/7 Linux Server + Client first, then executes prebuilt installation, HTTPS setup, health verification, and 1-click desktop/mobile pairing.
whenToUse: Use whenever the user asks to install, deploy, set up, upgrade, or configure AnywhereAI.
---

# Install & Configure AnywhereAI

Follow the complete, zero-ambiguity protocol in [`docs/AGENT_INSTALL.md`](../../../docs/AGENT_INSTALL.md).

## Mandatory First Step (Never Skip)
1. Perform a read-only local scan (`uname -sm`, list `~/.ssh/config` host aliases and `~/.ssh` key filenames — **never** read private key contents).
2. Ask the user to confirm:
   - **Option A — Full Local Mode**: Prebuilt desktop installer (embedded Hub + PostgreSQL + Chief). Zero server required; pauses when this computer sleeps.
   - **Option B — Remote 24/7 Server + Client (Recommended)**: Prebuilt single-bundle Linux server (`Core + Web + Chief + automatic HTTPS`, phone-ready) + desktop client with 1-click `anywhereai://connect` pairing.
3. Never compile from source unless explicitly requested. Never ask for SSH passwords or raw private keys in chat. Always list remote server changes and get confirmation before executing `install-server.sh`.
