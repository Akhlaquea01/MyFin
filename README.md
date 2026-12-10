<div align="center">

# 💎 MyFin

**An offline-first, zero-knowledge personal finance manager and encrypted ledger.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![React](https://img.shields.io/badge/React-19-61dafb.svg?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178c6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-8.0-646cff.svg?logo=vite&logoColor=white)](https://vitejs.dev/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-v4-38bdf8.svg?logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![PWA](https://img.shields.io/badge/PWA-Ready-5A0FC8.svg?logo=pwa&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps)
[![Security](https://img.shields.io/badge/Security-AES--256--GCM-green.svg)](docs/architecture/HLD.md#6-security-model)

</div>

---

## 🌟 Overview

**MyFin** is a modern, privacy-respecting Progressive Web App (PWA) designed to give you complete ownership of your personal finances. Unlike traditional cloud-based budgeting apps that centralize and monetize your bank records, MyFin runs **100% client-side**.

Every transaction, account balance, category, payee, and receipt attachment is encrypted in volatile browser memory before being committed to IndexedDB. No external servers. No cloud databases. No trackers.

---

## ✨ Features

- 🔐 **Zero-Knowledge Encryption**: All records encrypted with AES-256-GCM and PBKDF2 (210,000 rounds to unlock, 600,000 for backup files). Supports fingerprint unlock (WebAuthn in the browser, Android's own fingerprint prompt in the APK).
- 💳 **Multi-Account Ledger**: Track checking, savings, credit cards, investments, cash wallets, and loans in one unified double-sided register.
- 📉 **Debt Payoff Planner**: Simulate and execute **Debt Snowball** and **Debt Avalanche** payoff schedules with custom amortization modeling.
- 🎯 **Savings Goals**: Set visual milestone targets with dynamic pace projections based on your real savings rate.
- 🔔 **Recurring Bill Calendar**: Predictive scheduling for recurring income and expenses with envelope threshold overspending alerts.
- 🧾 **Encrypted Receipt Attachments**: Client-side compressed and encrypted image attachments stored securely alongside transactions.
- 🧠 **Smart Auto-Categorization**: Merchant normalization rules combined with streak-learning that surfaces automatic categorization suggestions.
- 📊 **Financial Health Score (0–100)**: Quantitative wellness diagnostic assessing emergency runway, savings rate, and debt-to-income (DTI) ratio.
- 📱 **PWA Web Share Target**: Native OS share integration allowing you to share bank SMS alerts and receipts directly into the Paste messages screen.
- 📲 **Android Auto-capture** _(APK only)_: Bank SMS and payment-app notifications (GPay, PhonePe, Paytm, bank apps) are read as they arrive and added to your Review queue, where you can edit and confirm them. Messages are locked away on arrival and only opened after you unlock the app.
- 🔄 **In-app updates** _(APK only)_: Every build is published as a versioned GitHub Release (`MyFin-vX.Y.Z.apk`). **About → App updates** checks for a newer one, downloads it and opens Android's installer — only when you press the button, and your data stays.
- 📥 **Multi-Account Statement Importer**: High-speed CSV and Excel parser with fuzzy column mapping and intelligent duplicate detection.
- 🤝 **Peer Lending & Borrowing**: Track money lent to or borrowed from contacts with settlement milestones and ledger integration.
- 📑 **Year-in-Review & Vector PDF Export**: Interactive annual retrospective infographic with vector-grade client-side PDF export.
- 🏷️ **Tag Taxonomy & Saved Filter Views**: Non-hierarchical multidimensional tagging with fast boolean query filters and saved presets.
- 🎨 **Starter Setup Templates**: Export and share sanitized configurations (categories, rules, budgets) without exposing private financial balances.
- 🚶 **Interactive Onboarding Tour**: Built-in spotlight guide introducing key workflows to new users.
- 🔁 **Recurring & Subscriptions in one place**: Track bills, income and subscriptions as recurring rules, and let MyFin find repeating charges in your history ("Found in your history") — including credit-card charges captured from SMS — so you can track them with one tap or dismiss them. Possibly-lapsed subscriptions are flagged.
- 📈 **Cash-Flow Forecasting**: Projects each account's balance 30/60/90 days out and warns in advance of a projected low or negative balance.
- 📐 **Budget vs. Actual Variance Report**: A dedicated month-range report comparing budgeted and actual spend per category.
- ✉️ **Envelope Rollover Budgeting**: Opt-in mode that carries a category's unspent budget — or its overspend deficit — into the next period.
- ⌘ **Global Command Palette**: Ctrl+K/Cmd+K quick search across transactions, payees, and accounts from anywhere in the app.
- 🧩 **Customizable Dashboard**: Hide, show, and reorder your Dashboard's widgets, persisted across sessions.
- 💾 **Scheduled Local Backups**: Optional automatic encrypted backups to a folder on your own device, checked on each unlock.

---

## 🛡️ Security & Cryptography

MyFin follows a strict **zero-knowledge architecture**:

- **Symmetric Cipher**: **AES-256-GCM** with a cryptographically secure, unique 96-bit Initialization Vector (IV) per record.
- **Key Derivation**: **PBKDF2-HMAC-SHA256** derived from the user's master PIN: **210,000 iterations** for the on-device key (it runs on every unlock, and is backed by an attempt lockout) and **600,000 iterations** for backup files, which leave the device and can be attacked offline.
- **Biometric Authentication**: Hardware-backed **WebAuthn PRF (Pseudo-Random Function)** extension in the browser; in the Android app, Android's **BiometricPrompt** with a Keystore key that only a fresh strong-biometric check can use. In both, biometrics only recover the PIN — they never replace it.
- **Searchable Encryption**: **Salted SHA-256 blind indexing** (per-installation salt) lets merchant aliases and tag names be looked up by exact match without their plaintext sitting in an IndexedDB index.
- **Concurrency Isolation**: **Web Locks API** single-instance coordinator prevents concurrent tab write conflicts.

For the full threat model and design rationale, read the **[High-Level Design](docs/architecture/HLD.md)**.

---

## 🚀 Getting Started

You need [Node.js](https://nodejs.org/) 24 (22.22.2+ also works; the repo sets `engine-strict=true`, so older releases refuse to install the dependencies) and [Git](https://git-scm.com/).

```bash
git clone https://github.com/Akhlaquea01/MyFin.git
cd MyFin
npm ci
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). Everything else — scripts, configuration files, editor setup, Windows notes — is in **[Development Setup](docs/development/SETUP.md)**.

---

## 🧪 Testing & Verification

MyFin includes a comprehensive suite of unit, integration, component and end-to-end tests:

```bash
npm run check                # TypeScript type check
npm run lint                 # Prettier + ESLint
npm run test:unit -- --run   # Unit, integration and component tests (Vitest)
npm run test:e2e             # Playwright end-to-end tests (~10 minutes)
npm run build                # Production bundle
```

These run on every pull request and on pushes to `master` ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)). See **[Testing](docs/testing/TESTING.md)** for the strategy and how to write tests.

---

## 📚 Documentation

Everything lives under [`docs/`](docs/README.md):

- 🏛️ **[Architecture](docs/architecture/HLD.md)**: [High-Level Design](docs/architecture/HLD.md) (system, principles, security model) and [Low-Level Design](docs/architecture/LLD.md) (modules, data flows, Android native layer).
- 🛠️ **[Development setup](docs/development/SETUP.md)** and **[Testing](docs/testing/TESTING.md)**.
- 📦 **[Build & deployment](docs/deployment/BUILD.md)**: production web build, hosting requirements, Android APK pipeline and releases.
- 📋 **[Feature catalog](docs/product/FEATURES.md)** and the **[Android app guide](docs/product/ANDROID_APP.md)** (differences from the web app, bank-message auto-capture).
- 🔧 **[Maintenance](docs/maintenance/TROUBLESHOOTING.md)**: troubleshooting, technical decisions and the audit log.

---

## 🤝 Contributing

Contributions are welcome! Whether you are reporting a bug, proposing a feature, or writing code, please check out our **[Contributing Guidelines](CONTRIBUTING.md)** and **[Code of Conduct](CODE_OF_CONDUCT.md)**.

---

## 🔒 Vulnerability Disclosure

If you discover a security vulnerability, please review our **[Security Policy](SECURITY.md)** and contact us directly at **[akhlaquea01@gmail.com](mailto:akhlaquea01@gmail.com)** instead of opening a public issue.

---

## 📄 License

MyFin is open-source software licensed under the **[MIT License](LICENSE)**.

Copyright (c) 2026 [Akhlaque](https://github.com/Akhlaquea01).
