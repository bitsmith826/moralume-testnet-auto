import { formatEther, parseEther } from 'viem';
import {
  GIWA_FAUCET_URL,
  SETTINGS,
  giwaSepolia,
  loadPrivateKeys,
} from './config.js';
import {
  buildPnlShare,
  createTokenLaunch,
  fetchLaunches,
  getTokenBalance,
  swapGraduatedPool,
  tradeBondingCurve,
} from './moralume.js';
import {
  createClients,
  createReadOnlyClient,
  getBalances,
  sendTx,
  shortAddr,
  sleep,
  unwrapAllWeth,
} from './wallet.js';

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

async function cmdStatus() {
  const keys = loadPrivateKeys();
  const publicClient = createReadOnlyClient();
  const block = await publicClient.getBlockNumber();
  console.log(`GIWA Sepolia (chain ${giwaSepolia.id}) | Latest block: ${block}`);

  if (keys.length === 0) {
    console.log('No private keys configured in .env or keys.txt.');
  } else {
    console.log(`Loaded ${keys.length} wallet(s):`);
    for (let i = 0; i < keys.length; i++) {
      const { account } = createClients(keys[i]);
      const { eth, weth } = await getBalances(publicClient, account.address);
      const low = eth < SETTINGS.minBalanceWei ? ' [LOW - claim at https://faucet.giwa.io]' : '';
      console.log(`  [${i + 1}] ${account.address} | ETH: ${formatEther(eth)} | WETH: ${formatEther(weth)}${low}`);
    }
  }

  try {
    const { items, pools } = await fetchLaunches();
    const activeCurves = items.filter((t) => t.status === 1);
    const graduatedPools = pools.filter((p) => p.status === 3);
    console.log(`Moralume Indexer: ${activeCurves.length} active curves, ${graduatedPools.length} graduated pools`);
  } catch (err) {
    console.log(`Moralume Indexer check skipped: ${err.message}`);
  }
}

async function runForAllWallets(fn) {
  const keys = loadPrivateKeys();
  if (keys.length === 0) {
    console.error('No private keys found. Set PRIVATE_KEYS in .env or add keys to keys.txt');
    process.exitCode = 1;
    return;
  }

  const walletsArg = getArg('--wallets');
  const filter = walletsArg
    ? new Set(walletsArg.split(',').map((s) => Number(s.trim())))
    : null;

  for (let i = 0; i < keys.length; i++) {
    if (filter && !filter.has(i + 1)) continue;
    const { account, publicClient, walletClient } = createClients(keys[i]);
    console.log(`\n=== Wallet [${i + 1}/${keys.length}]: ${account.address} ===`);
    try {
      await fn(walletClient, publicClient, i);
    } catch (err) {
      console.error(`  [ERROR] ${err.shortMessage || err.message}`);
    }
    if (i < keys.length - 1) {
      await sleep(SETTINGS.delayMs);
    }
  }
}

async function cmdAuto() {
  let launchesCache = null;
  try {
    launchesCache = await fetchLaunches();
  } catch (err) {
    console.log(`Warning: Could not fetch /api/launches (${err.message})`);
  }

  await runForAllWallets(async (walletClient, publicClient) => {
    const addr = walletClient.account.address;
    const { eth, weth } = await getBalances(publicClient, addr);
    console.log(`  Balance: ${formatEther(eth)} ETH | ${formatEther(weth)} WETH`);

    if (eth < SETTINGS.minBalanceWei && !SETTINGS.dryRun) {
      console.log(`  [SKIP] Low GIWA ETH (< ${formatEther(SETTINGS.minBalanceWei)} ETH). Claim faucet at: ${GIWA_FAUCET_URL}`);
      return;
    }

    // 1. Create a new token on Moralume
    const created = await createTokenLaunch(walletClient, publicClient);
    await sleep(SETTINGS.delayMs);

    // 2. Trade the bonding curve (buy then sell 50% back)
    const targetCurve = created.curve || launchesCache?.items?.find((t) => t.status === 1)?.curve;
    const targetToken = created.token || launchesCache?.items?.find((t) => t.status === 1)?.token;
    const targetSymbol = created.symbol || 'TOKEN';

    let spentWei = 0n;
    let receivedWei = 0n;

    if (targetCurve) {
      console.log(`  Buying on curve ${shortAddr(targetCurve)} with ${formatEther(SETTINGS.buyAmountWei)} WETH...`);
      await tradeBondingCurve(walletClient, publicClient, {
        curveAddress: targetCurve,
        side: 'buy',
        amountIn: SETTINGS.buyAmountWei,
      });
      spentWei += SETTINGS.buyAmountWei;
      await sleep(SETTINGS.delayMs);

      if (targetToken && !SETTINGS.dryRun) {
        const { balance, decimals } = await getTokenBalance(publicClient, targetToken, addr);
        if (balance > 0n) {
          const sellAmt = balance / 2n;
          console.log(`  Selling 50% of $${targetSymbol} back on curve...`);
          const sellRes = await tradeBondingCurve(walletClient, publicClient, {
            curveAddress: targetCurve,
            side: 'sell',
            amountIn: sellAmt,
          });
          receivedWei += sellRes.expectedOut;
          await sleep(SETTINGS.delayMs);
        }

        const after = await getTokenBalance(publicClient, targetToken, addr);
        const pnl = buildPnlShare({
          symbol: targetSymbol,
          tokenAddress: targetToken,
          spentWei,
          receivedWei,
          tokenBalance: after.balance,
          decimals,
        });
        console.log('\n  --- Share P&L ---');
        console.log(pnl.text.split('\n').map((l) => `  ${l}`).join('\n'));
        console.log(`  X Share URL: ${pnl.intentUrl}\n`);
      }
    }

    // 3. Swap on a graduated ARL pool (if available)
    const gradPool = launchesCache?.pools?.find((p) => p.status === 3 && p.pool && p.token);
    if (gradPool) {
      console.log(`  Swapping on graduated ${gradPool.model || 'concentrated'} ARL pool (${gradPool.symbol})...`);
      await swapGraduatedPool(walletClient, publicClient, {
        poolAddress: gradPool.pool,
        model: gradPool.model || 'concentrated',
        tokenAddress: gradPool.token,
        side: 'buy',
        amountIn: SETTINGS.poolSwapAmountWei,
      });
    }
  });
}

async function cmdCreate() {
  const name = getArg('--name');
  const symbol = getArg('--symbol');
  await runForAllWallets(async (walletClient, publicClient) => {
    await createTokenLaunch(walletClient, publicClient, {
      ...(name ? { name } : {}),
      ...(symbol ? { symbol } : {}),
    });
  });
}

async function cmdTrade() {
  let curve = getArg('--curve');
  if (!curve) {
    const { items } = await fetchLaunches();
    const active = items.find((t) => t.status === 1);
    if (!active) throw new Error('No active curves found on Moralume');
    curve = active.curve;
    console.log(`Selected active curve: ${active.name} ($${active.symbol}) at ${curve}`);
  }

  await runForAllWallets(async (walletClient, publicClient) => {
    const buyRes = await tradeBondingCurve(walletClient, publicClient, {
      curveAddress: curve,
      side: 'buy',
      amountIn: SETTINGS.buyAmountWei,
    });
    await sleep(SETTINGS.delayMs);
    if (!SETTINGS.dryRun) {
      const { balance } = await getTokenBalance(publicClient, buyRes.baseToken, walletClient.account.address);
      if (balance > 0n) {
        await tradeBondingCurve(walletClient, publicClient, {
          curveAddress: curve,
          side: 'sell',
          amountIn: balance / 2n,
        });
      }
    }
  });
}

async function cmdSwapPool() {
  const { pools } = await fetchLaunches();
  const gradPool = pools.find((p) => p.status === 3 && p.pool && p.token);
  if (!gradPool) {
    console.log('No graduated ARL pools found.');
    return;
  }
  console.log(`Selected graduated pool: ${gradPool.name} ($${gradPool.symbol}) at ${gradPool.pool}`);
  await runForAllWallets(async (walletClient, publicClient) => {
    await swapGraduatedPool(walletClient, publicClient, {
      poolAddress: gradPool.pool,
      model: gradPool.model || 'concentrated',
      tokenAddress: gradPool.token,
      side: 'buy',
      amountIn: SETTINGS.poolSwapAmountWei,
    });
  });
}

async function cmdWrap() {
  const amount = parseEther(getArg('--amount') || '0.001');
  await runForAllWallets(async (walletClient, publicClient) => {
    const { ensureWeth } = await import('./wallet.js');
    await ensureWeth(walletClient, publicClient, amount);
  });
}

async function cmdUnwrap() {
  await runForAllWallets(async (walletClient, publicClient) => {
    await unwrapAllWeth(walletClient, publicClient);
  });
}

async function cmdDistribute() {
  const keys = loadPrivateKeys();
  if (keys.length < 2) {
    console.log('Need at least 2 private keys (first wallet funds the rest).');
    return;
  }
  const amount = parseEther(getArg('--amount') || '0.005');
  const { account: sender, publicClient, walletClient } = createClients(keys[0]);
  console.log(`Distributing ${formatEther(amount)} ETH from ${sender.address} to ${keys.length - 1} wallet(s)...`);

  for (let i = 1; i < keys.length; i++) {
    const { account: recipient } = createClients(keys[i]);
    await sendTx(walletClient, publicClient, { to: recipient.address, value: amount }, `Send to ${shortAddr(recipient.address)}`);
    await sleep(SETTINGS.delayMs);
  }
}

const command = process.argv[2] || 'auto';
const handlers = {
  status: cmdStatus,
  auto: cmdAuto,
  create: cmdCreate,
  trade: cmdTrade,
  'swap-pool': cmdSwapPool,
  wrap: cmdWrap,
  unwrap: cmdUnwrap,
  distribute: cmdDistribute,
};

if (!handlers[command]) {
  console.log(`Unknown command "${command}". Available: ${Object.keys(handlers).join(', ')}`);
  process.exit(1);
}

handlers[command]().catch((err) => {
  console.error('Fatal error:', err.shortMessage || err.message);
  process.exit(1);
});
