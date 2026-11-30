# Moralume Testnet Automation (GIWA Sepolia)

> **Disclaimer / Tujuan Edukasi:**
> Proyek ini dibuat **khusus untuk tujuan edukasi dan pembelajaran** mengenai interaksi smart contract di jaringan testnet **GIWA Sepolia (Chain ID `91342`)** menggunakan `@ammora-protocol/sdk` dan `viem` (pembuatan token, bonding curve, ARL pool swap, dan manajemen transaksi EVM).
> **Jangan pernah menggunakan private key atau mnemonic wallet utama / mainnet.** Gunakan hanya wallet khusus testnet dan jangan pernah meng-commit file `.env` atau `keys.txt` ke GitHub.

---

Automated testnet runner for [Moralume](https://www.moralume.fun), built on `@ammora-protocol/sdk@0.3.9` and `viem` targeting **GIWA Sepolia (Chain ID `91342`)**.

## Features
- **Multi-wallet support**: Load one or more testnet private keys or BIP39 mnemonics via `.env` (`PRIVATE_KEYS`) or `keys.txt` (both gitignored).
- **Balance & Faucet check**: Checks GIWA ETH & WETH balances. Note: `https://faucet.giwa.io` is protected by Cloudflare, so claim GIWA ETH manually in your browser (or use `npm run distribute` to fund multiple testnet wallets from your first funded testnet wallet).
- **Create Token + Bonding Curve**: Launches a new token via `AmmoraLaunchFactoryV4` (`createLaunchWithTokenConfig`, `configId: 114` Standard or `115` Anti-sniper) with on-chain metadata.
- **Trade Bonding Curve**: Wraps ETH -> WETH if needed, approves exact amount (no unlimited approvals), buys & sells on the bonding curve via `AmmoraV4LaunchCurveClient`, and automatically migrates if the curve reaches `ReadyToMigrate`.
- **Swap Graduated ARL Pool**: Swaps ETH -> token on graduated Ammora ARL pools via `AmmoraSwapClient` (`prepareExactIn`).
- **Share P&L**: Calculates realized P&L and generates a ready-to-post X/Twitter share URL (matching Moralume's client-side `Share P&L` feature).

## Setup
1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure your testnet keys:
   - Copy `.env.example` to `.env` and fill `PRIVATE_KEYS=0x...` (comma-separated for multiple wallets), **or**
   - Copy `keys.example.txt` to `keys.txt` and put one private key or mnemonic per line.

## Usage
- **Check balances & Moralume indexer status**:
  ```bash
  npm run status
  ```
- **Run full testnet flow (Create token -> Buy & Sell curve -> Swap graduated pool -> Share P&L)**:
  ```bash
  npm start
  ```
- **Individual commands**:
  - `npm run create` (or `node src/index.js create --name "MyToken" --symbol "MYT"`)
  - `npm run trade` (or `node src/index.js trade --curve 0x... --wallets 1,2`)
  - `npm run swap-pool`
  - `npm run wrap` / `npm run unwrap`
  - `npm run distribute -- --amount 0.005` (send GIWA ETH from wallet #1 to all other wallets)
- **Dry run (simulate & quote without sending transactions)**:
  ```powershell
  $env:DRY_RUN="true"; npm start
  ```
