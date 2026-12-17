// Read-only pre-launch check against the real network: simulates (eth_call, no transaction,
// no gas spent) deploying a vault, queueing a transfer signed with a one-time key, and a
// guardian cancel, all on Robinhood Chain's actual EVM. Also reports gas price and estimated costs.
//
//   npx hardhat compile && node scripts/preflight.js [rpc]
const path = require("path");
const { ethers } = require("ethers");
const wots = require("../lib/wots");
const { KIND, NATIVE, encode, messageHash } = require("../lib/vault");

const RPC = process.argv[2] || process.env.ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com";
const art = (p) => require(path.join(__dirname, "..", "artifacts", "contracts", p));

(async () => {
  const p = new ethers.JsonRpcProvider(RPC);
  const net = await p.getNetwork();
  const block = await p.getBlock("latest");
  console.log(`network  chain ${net.chainId}, block ${block.number}, ${new Date(block.timestamp * 1000).toISOString()}`);

  // a throwaway caller: the simulated Preflight contract address follows from it (nonce 0)
  const from = ethers.Wallet.createRandom().address;
  const preflight = ethers.getCreateAddress({ from, nonce: 0 });
  const vault = ethers.getCreateAddress({ from: preflight, nonce: 1 });

  process.stdout.write("keys     generating a key set… ");
  const keys = wots.keygen(wots.randomSecret(), wots.randomSecret());
  console.log("done");
  const data = encode.transfer(NATIVE, "0x000000000000000000000000000000000000dEaD", 1n);
  const m = messageHash({ chainId: net.chainId, vault, epoch: 0, id: 0, kind: KIND.TRANSFER, data });
  const s = wots.sign(keys, 0, m);

  const P = art("test/Preflight.sol/Preflight.json");
  const deployData = new ethers.ContractFactory(P.abi, P.bytecode).interface.encodeDeploy([keys.root, keys.seed, data, 0, s.sig, s.path]);
  const tx = { from, data: ethers.concat([P.bytecode, deployData]) };
  const ret = await p.call(tx);
  const [vaultAddr, deployGas, queueGas, cancelled] = ethers.AbiCoder.defaultAbiCoder().decode(["address", "uint256", "uint256", "bool"], ret);
  if (vaultAddr !== vault) throw new Error("unexpected vault address");
  console.log(`vault    deploys on Robinhood Chain's EVM: ok (~${deployGas} gas inside the simulation)`);
  console.log(`sign     one-time signature accepted on-chain: ok (queue ~${queueGas} gas)`);
  console.log(`guardian cancel works: ${cancelled ? "ok" : "FAILED"}`);

  // a real standalone deployment estimate
  const V = art("YEkosVault.sol/YEkosVault.json");
  const vd = new ethers.ContractFactory(V.abi, V.bytecode).interface.encodeDeploy([keys.root, keys.seed, ethers.ZeroAddress, 86400]);
  const deployEst = await p.estimateGas({ from, data: ethers.concat([V.bytecode, vd]) });
  const fee = await p.getFeeData();
  const gp = fee.gasPrice ?? fee.maxFeePerGas ?? 0n;
  const cost = (g) => `${ethers.formatEther(g * gp)} ETH`;
  console.log(`gas      price ${ethers.formatUnits(gp, "gwei")} gwei`);
  console.log(`cost     deploy vault ≈ ${deployEst} gas ≈ ${cost(deployEst)}`);
  console.log(`cost     queue a transfer ≈ ${queueGas + 21000n + 30000n} gas ≈ ${cost(queueGas + 51000n)} (incl. base + calldata, approx.)`);
  console.log(cancelled ? "\nPREFLIGHT OK" : "\nPREFLIGHT FAILED");
})().catch((e) => { console.error("PREFLIGHT FAILED:", e.shortMessage || e.message); process.exit(1); });
