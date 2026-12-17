// Log queries that fit Robinhood Chain's public RPC. It answers eth_getLogs for at most
// 10,000,000 blocks with an address filter and 30,000 blocks without one, and it rate-limits
// bursts, so ranges are split into chunks, run a few at a time and retried with backoff.
export const SPAN_ADDR = 10_000_000;
export const SPAN_TOPIC = 30_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function once(rp, filter, from, to) {
  for (let a = 0; ; a++) {
    try { return await rp.getLogs({ ...filter, fromBlock: from, toBlock: to }); }
    catch (e) { if (a >= 4) throw e; await sleep(300 * 2 ** a); }
  }
}

// all logs matching `filter` in [from, to], oldest first
export async function getLogsChunked(rp, filter, from, to, span, parallel = 3) {
  const ranges = [];
  for (let b = from; b <= to; b += span) ranges.push([b, Math.min(to, b + span - 1)]);
  const out = new Array(ranges.length);
  let next = 0;
  await Promise.all([...Array(Math.min(parallel, ranges.length))].map(async () => {
    while (next < ranges.length) { const i = next++; out[i] = await once(rp, filter, ...ranges[i]); }
  }));
  return out.flat();
}

// The block a vault was deployed in. Its constructor emits Rotated(epoch 0), the vault's
// first log; search for it backwards from the latest block. Doesn't need an archive node.
export async function findDeployBlock(rp, addr, rotatedTopic, latest) {
  for (let to = latest; to >= 0; to -= SPAN_ADDR) {
    const logs = await once(rp, { address: addr, topics: [rotatedTopic] }, Math.max(0, to - SPAN_ADDR + 1), to);
    const first = logs.find((l) => BigInt(l.data.slice(0, 66)) === 0n);
    if (first) return first.blockNumber;
  }
  return 0;
}
