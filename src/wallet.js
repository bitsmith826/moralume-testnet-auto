import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  http,
  parseAbi,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { CONTRACTS, GIWA_EXPLORER_URL, GIWA_RPC_URL, SETTINGS, giwaSepolia } from './config.js';

export const wethAbi = parseAbi([
  'function deposit() payable',
  'function withdraw(uint256 wad)',
  'function balanceOf(address owner) view returns (uint256)',
]);

export function createClients(keyOrEntry) {
  const account =
    typeof keyOrEntry === 'string'
      ? privateKeyToAccount(keyOrEntry)
      : keyOrEntry.type === 'mnemonic'
        ? mnemonicToAccount(keyOrEntry.value)
        : privateKeyToAccount(keyOrEntry.value);
  const transport = http(GIWA_RPC_URL, { timeout: 30_000, retryCount: 5, retryDelay: 1000 });
  const publicClient = createPublicClient({
    chain: giwaSepolia,
    transport,
    batch: { multicall: true },
  });
  const walletClient = createWalletClient({ account, chain: giwaSepolia, transport });
  return { account, publicClient, walletClient };
}

export function createReadOnlyClient() {
  return createPublicClient({
    chain: giwaSepolia,
    transport: http(GIWA_RPC_URL, { timeout: 30_000, retryCount: 5, retryDelay: 1000 }),
    batch: { multicall: true },
  });
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function shortAddr(addr) {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export function txUrl(hash) {
  return `${GIWA_EXPLORER_URL}/tx/${hash}`;
}

export async function getBalances(publicClient, address) {
  const [eth, weth] = await Promise.all([
    publicClient.getBalance({ address }),
    publicClient.readContract({
      address: CONTRACTS.weth,
      abi: wethAbi,
      functionName: 'balanceOf',
      args: [address],
    }),
  ]);
  return { eth, weth };
}

export async function sendTx(walletClient, publicClient, tx, label) {
  if (SETTINGS.dryRun) {
    console.log(`  [DRY-RUN] Would send "${label}" to ${tx.to} (value=${formatEther(tx.value ?? 0n)} ETH)`);
    return null;
  }

  let hash;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const nonce = await publicClient.getTransactionCount({
        address: walletClient.account.address,
        blockTag: 'pending',
      });
      hash = await walletClient.sendTransaction({
        account: walletClient.account,
        chain: giwaSepolia,
        to: tx.to,
        data: tx.data,
        value: tx.value ?? 0n,
        nonce,
      });
      break;
    } catch (err) {
      const msg = String(err?.shortMessage || err?.message || '');
      if (attempt < 3 && /nonce/i.test(msg)) {
        await sleep(2000);
        continue;
      }
      throw err;
    }
  }

  console.log(`  -> ${label} tx: ${txUrl(hash)}`);
  const receipt = await publicClient.waitForTransactionReceipt({
    hash,
    pollingInterval: 1500,
    timeout: 120_000,
  });

  if (receipt.status !== 'success') {
    throw new Error(`${label} reverted (tx: ${hash})`);
  }
  return receipt;
}

export async function ensureWeth(walletClient, publicClient, neededWei) {
  const { eth, weth } = await getBalances(publicClient, walletClient.account.address);
  if (weth >= neededWei) return null;

  const missing = neededWei - weth;
  if (eth < missing && !SETTINGS.dryRun) {
    throw new Error(
      `Insufficient ETH to wrap ${formatEther(missing)} WETH (have ${formatEther(eth)} ETH)`
    );
  }

  const data = encodeFunctionData({ abi: wethAbi, functionName: 'deposit' });
  return sendTx(walletClient, publicClient, { to: CONTRACTS.weth, data, value: missing }, 'Wrap ETH -> WETH');
}

export async function unwrapAllWeth(walletClient, publicClient) {
  const weth = await publicClient.readContract({
    address: CONTRACTS.weth,
    abi: wethAbi,
    functionName: 'balanceOf',
    args: [walletClient.account.address],
  });
  if (weth <= 0n) {
    console.log('  -> No WETH to unwrap.');
    return null;
  }
  const data = encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [weth] });
  return sendTx(walletClient, publicClient, { to: CONTRACTS.weth, data, value: 0n }, `Unwrap ${formatEther(weth)} WETH -> ETH`);
}

export async function ensureAllowance(walletClient, publicClient, token, spender, amount) {
  const allowance = await publicClient.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [walletClient.account.address, spender],
  });

  if (allowance >= amount) return null;

  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [spender, amount],
  });

  return sendTx(walletClient, publicClient, { to: token, data, value: 0n }, `Approve ${shortAddr(token)}`);
}
