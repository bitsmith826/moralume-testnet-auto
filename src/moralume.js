import { encodeFunctionData, erc20Abi, formatEther, formatUnits } from 'viem';
import {
  AmmoraSwapClient,
  AmmoraV4LaunchCurveClient,
  ammoraLaunchFactoryV4Abi,
  classifyAmmoraV4ExactInputFill,
  getAmmoraV4ConfigAtBlock,
  giwaSepoliaAutoRouteDeploymentCatalog,
  giwaSepoliaAutoRoutePoolProfiles,
  parseAmmoraV4LaunchCreatedReceipt,
} from '@ammora-protocol/sdk';
import { CONTRACTS, MORALUME_API_URL, MORALUME_SITE_URL, SETTINGS } from './config.js';
import { ensureAllowance, ensureWeth, sendTx, shortAddr, sleep } from './wallet.js';

const ADJECTIVES = ['Lume', 'Giwa', 'Aura', 'Nova', 'Glow', 'Moon', 'Spark', 'Sol', 'Vibe', 'Pulse'];
const NOUNS = ['Cat', 'Fox', 'Orb', 'Star', 'Mint', 'Wave', 'Beam', 'Gem', 'Coin', 'Bot'];

export function randomTokenSpec() {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  const suffix = Math.floor(100 + Math.random() * 900);
  const name = `${adj}${noun} ${suffix}`;
  const symbol = `${adj.slice(0, 3)}${noun.slice(0, 3)}${String(suffix).slice(0, 2)}`.toUpperCase();
  return {
    name,
    symbol,
    description: `Community test launch ${name} on Moralume (GIWA Sepolia).`,
  };
}

export async function fetchLaunches() {
  const res = await fetch(`${MORALUME_API_URL}/launches`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Moralume API /launches returned ${res.status}`);
  }
  const data = await res.json();
  return {
    items: Array.isArray(data.items) ? data.items : [],
    pools: Array.isArray(data.pools) ? data.pools : [],
  };
}

export async function createTokenLaunch(walletClient, publicClient, options = {}) {
  const spec = { ...randomTokenSpec(), ...options };
  const configId = options.configId ?? SETTINGS.launchConfigId;

  const blockNumber = await publicClient.getBlockNumber();
  const cfg = await getAmmoraV4ConfigAtBlock(
    publicClient,
    CONTRACTS.configRegistry,
    configId,
    blockNumber
  );

  if (!cfg.enabled) {
    throw new Error(`Launch configId ${configId} is currently disabled on-chain.`);
  }

  const metadata = {
    name: spec.name,
    symbol: spec.symbol,
    description: spec.description,
    launchpad: 'Moralume',
  };
  const metadataURI = `data:application/json,${JSON.stringify(metadata)}`;

  const data = encodeFunctionData({
    abi: ammoraLaunchFactoryV4Abi,
    functionName: 'createLaunchWithTokenConfig',
    args: [
      spec.name,
      spec.symbol,
      metadataURI,
      metadataURI,
      configId,
      cfg.config.tokenDecimals,
    ],
  });

  console.log(`  Creating token "${spec.name}" ($${spec.symbol}) with configId=${configId}...`);
  const receipt = await sendTx(
    walletClient,
    publicClient,
    { to: CONTRACTS.launchFactory, data, value: cfg.config.poolCreationFee },
    `Create $${spec.symbol}`
  );

  if (!receipt) {
    return { token: null, curve: null, ...spec, decimals: cfg.config.tokenDecimals };
  }

  const parsed = parseAmmoraV4LaunchCreatedReceipt(receipt, CONTRACTS.launchFactory);
  console.log(`  [OK] Created token: ${parsed.token} | curve: ${parsed.curve}`);
  return {
    token: parsed.token,
    curve: parsed.curve,
    name: spec.name,
    symbol: spec.symbol,
    decimals: cfg.config.tokenDecimals,
    txHash: receipt.transactionHash,
  };
}

export async function tradeBondingCurve(
  walletClient,
  publicClient,
  { curveAddress, side, amountIn, slippageBps = SETTINGS.slippageBps, migrateIfReady = true }
) {
  const baseForQuote = side === 'sell';
  const curveClient = new AmmoraV4LaunchCurveClient(publicClient, curveAddress, {
    launchFactory: CONTRACTS.launchFactory,
    feePolicy: CONTRACTS.feePolicy,
  });

  let blockNumber;
  let state;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      blockNumber = await publicClient.getBlockNumber();
      state = await curveClient.getStateAtBlock(blockNumber);
      break;
    } catch (err) {
      if (attempt === 5) throw err;
      await sleep(2500);
    }
  }
  if (state.status !== 1) {
    throw new Error(`Curve ${curveAddress} is not active (status=${state.status})`);
  }

  const quote = await curveClient.quoteExactInputAtBlock(amountIn, baseForQuote, blockNumber);
  const fill = classifyAmmoraV4ExactInputFill(quote, baseForQuote);
  if (fill.kind === 'partial' || fill.kind === 'terminal-dust' || quote.amountOut <= 0n) {
    throw new Error(`Cannot fill ${side} order on curve ${curveAddress} (kind=${fill.kind})`);
  }

  if (side === 'buy') {
    await ensureWeth(walletClient, publicClient, amountIn);
    await ensureAllowance(walletClient, publicClient, CONTRACTS.weth, curveAddress, amountIn);
  } else {
    await ensureAllowance(walletClient, publicClient, state.baseToken, curveAddress, amountIn);
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const plan = await curveClient.planSwapExactInput({
    includedAmountIn: amountIn,
    baseForQuote,
    allowPartialFill: fill.allowPartialFill,
    slippageBps,
    recipient: walletClient.account.address,
    deadline,
  });

  const receipt = await sendTx(
    walletClient,
    publicClient,
    plan.transaction,
    `${side === 'buy' ? 'Buy' : 'Sell'} on curve ${shortAddr(curveAddress)}`
  );

  if (receipt && migrateIfReady) {
    await sleep(1000);
    const nextBlock = await publicClient.getBlockNumber();
    const nextState = await curveClient.getStateAtBlock(nextBlock);
    if (nextState.status === 2) {
      console.log(`  Curve ${shortAddr(curveAddress)} is ReadyToMigrate! Migrating to ARL pool...`);
      const mig = await curveClient.planMigrateAtBlock(nextBlock);
      await sendTx(walletClient, publicClient, mig.transaction, 'Migrate curve -> ARL pool');
    }
  }

  return {
    receipt,
    baseToken: state.baseToken,
    expectedOut: quote.amountOut,
  };
}

export async function getTokenBalance(publicClient, tokenAddress, owner) {
  const [balance, decimals] = await Promise.all([
    publicClient.readContract({
      address: tokenAddress,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    }),
    publicClient.readContract({
      address: tokenAddress,
      abi: erc20Abi,
      functionName: 'decimals',
    }),
  ]);
  return { balance, decimals };
}

export async function swapGraduatedPool(
  walletClient,
  publicClient,
  { poolAddress, model = 'concentrated', tokenAddress, side = 'buy', amountIn, slippageBps = SETTINGS.slippageBps }
) {
  const swapClient = await AmmoraSwapClient.create(publicClient, {
    deploymentCatalog: giwaSepoliaAutoRouteDeploymentCatalog,
    factoryProfiles: giwaSepoliaAutoRoutePoolProfiles,
  });
  const tokenIn = side === 'buy' ? CONTRACTS.weth : tokenAddress;
  const prepared = await swapClient.prepareExactIn({
    model,
    pool: poolAddress,
    tokenIn,
    amountIn,
    inputAsset: side === 'buy' ? 'native' : 'erc20',
    outputAsset: side === 'sell' ? 'native' : 'erc20',
    payer: walletClient.account.address,
    recipient: walletClient.account.address,
    slippageBps,
    executionMode: 'direct-wallet',
  });

  if (prepared.quote.remainderAmountIn && prepared.quote.remainderAmountIn > 0n) {
    throw new Error('Graduated pool cannot fill full amount');
  }

  for (const req of prepared.approvalRequirements || []) {
    await ensureAllowance(walletClient, publicClient, req.token, req.spender, req.amount);
  }

  const receipt = await sendTx(
    walletClient,
    publicClient,
    prepared.transaction,
    `Pool ${side} on ${shortAddr(poolAddress)}`
  );

  return { receipt, expectedOut: prepared.quote.expectedAmountOut };
}

export function buildPnlShare({ symbol, tokenAddress, spentWei, receivedWei, tokenBalance, decimals }) {
  const spent = Number(formatEther(spentWei));
  const received = Number(formatEther(receivedWei));
  const netEth = received - spent;
  const pct = spent > 0 ? (netEth / spent) * 100 : 0;
  const sign = netEth >= 0 ? '+' : '';
  const held = formatUnits(tokenBalance, decimals);

  const text = [
    `Trading $${symbol} on Moralume (GIWA Sepolia)`,
    `Spent: ${spent.toFixed(5)} ETH | Returned: ${received.toFixed(5)} ETH`,
    `Realized P&L: ${sign}${netEth.toFixed(5)} ETH (${sign}${pct.toFixed(1)}%) | Holding: ${held} ${symbol}`,
    `${MORALUME_SITE_URL}/#/token/${tokenAddress}`,
  ].join('\n');

  const intentUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(text)}`;
  return { text, intentUrl };
}
