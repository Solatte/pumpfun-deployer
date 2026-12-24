// @ts-nocheck
export function gameBps(marketCap) {
  if (!Number.isFinite(marketCap) || marketCap < 0) throw new Error('Invalid market cap');
  return marketCap < 20_000 ? 3000 : marketCap <= 200_000 ? 4000 : 5000;
}

export function splitLamports(amount, bps) {
  const total = BigInt(amount);
  const game = total * BigInt(bps) / 10_000n;
  return { game, personal: total - game };
}

export function equalShares(amount, wallets) {
  const recipients = [...new Set(wallets)].sort();
  const total = BigInt(amount);
  if (!recipients.length) return [];
  if (total < BigInt(recipients.length)) throw new Error('Too little SOL for equal shares');
  const each = total / BigInt(recipients.length);
  let extra = total % BigInt(recipients.length);
  return recipients.map(wallet => {
    const value = each + (extra-- > 0n ? 1n : 0n);
    return { wallet, lamports: value };
  });
}

export function selectMarketCap(pairs, mint) {
  if (!Array.isArray(pairs)) throw new Error('Invalid DexScreener response');
  const eligible = pairs.filter(p => p?.chainId === 'solana' && p?.baseToken?.address === mint &&
    ['pumpfun', 'pumpswap'].includes(p?.dexId) &&
    ['So11111111111111111111111111111111111111112', '11111111111111111111111111111111'].includes(p?.quoteToken?.address) &&
    Number.isFinite(p?.marketCap) && p.marketCap >= 0);
  if (!eligible.length) throw new Error('No usable Pump SOL market cap');
  const preferred = eligible.filter(p => p.dexId === 'pumpswap');
  const candidates = preferred.length ? preferred : eligible;
  if (candidates.length !== 1) throw new Error('Ambiguous Pump market cap');
  return { marketCap: candidates[0].marketCap, pairAddress: candidates[0].pairAddress, dexId: candidates[0].dexId };
}
