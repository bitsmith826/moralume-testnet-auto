import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { defineChain, parseEther } from 'viem';
import { giwaSepoliaAutoRouteDeployment } from '@ammora-protocol/sdk';

dotenv.config();

export const deployment = giwaSepoliaAutoRouteDeployment;

export const GIWA_RPC_URL = process.env.GIWA_RPC_URL || deployment.chain.rpcUrls[0];
export const GIWA_EXPLORER_URL = deployment.chain.blockExplorerUrl;
export const MORALUME_SITE_URL = 'https://www.moralume.fun';
export const MORALUME_API_URL = `${MORALUME_SITE_URL}/api`;
export const GIWA_FAUCET_URL = 'https://faucet.giwa.io';

export const giwaSepolia = defineChain({
  id: deployment.chain.id,
  name: deployment.chain.name,
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: {
    default: { http: [GIWA_RPC_URL] },
  },
  blockExplorers: {
    default: { name: 'GIWA Explorer', url: GIWA_EXPLORER_URL },
  },
  testnet: true,
});

export const CONTRACTS = {
  launchFactory: deployment.contracts.launch.factory,
  configRegistry: deployment.contracts.launch.configRegistry,
  feePolicy: deployment.contracts.launch.feePolicy,
  graduationAdapter: deployment.contracts.launch.graduationAdapter,
  weth: deployment.contracts.tokens.wrappedNative,
};

export const SETTINGS = {
  launchConfigId: BigInt(process.env.LAUNCH_CONFIG_ID || '114'),
  buyAmountWei: parseEther(process.env.BUY_AMOUNT_ETH || '0.0005'),
  poolSwapAmountWei: parseEther(process.env.POOL_SWAP_AMOUNT_ETH || '0.0002'),
  minBalanceWei: parseEther(process.env.MIN_BALANCE_ETH || '0.002'),
  slippageBps: Number(process.env.SLIPPAGE_BPS || '300'),
  delayMs: Number(process.env.DELAY_MS || '2000'),
  dryRun: String(process.env.DRY_RUN || 'false').toLowerCase() === 'true',
};

function normalizeEntry(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  // Check if it looks like a BIP39 mnemonic (12 or 24 words)
  const words = trimmed.split(/\s+/);
  if (words.length === 12 || words.length === 24) {
    return { type: 'mnemonic', value: words.join(' ') };
  }

  const hex = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`Invalid key/mnemonic format (got ${words.length} words / length ${trimmed.length})`);
  }
  return { type: 'privateKey', value: hex };
}

export function loadPrivateKeys() {
  const entries = [];
  const seen = new Set();
  const add = (entry) => {
    if (!entry || seen.has(entry.value)) return;
    seen.add(entry.value);
    entries.push(entry);
  };

  const envKeys = process.env.PRIVATE_KEYS || process.env.PRIVATE_KEY || '';
  for (const part of envKeys.split(',')) {
    add(normalizeEntry(part));
  }

  const keysFile = path.resolve(process.cwd(), 'keys.txt');
  if (fs.existsSync(keysFile)) {
    const lines = fs.readFileSync(keysFile, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      add(normalizeEntry(line));
    }
  }

  return entries;
}
