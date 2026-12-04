// Writes the Solidity standard-JSON input for YEkosVault, for source verification on
// Sourcify (which supports Elysium, chain 99901) or any explorer that accepts it.
//
//   npx hardhat compile && node scripts/verify-input.js
//
// Then upload verify/YEkosVault.input.json with the contract address at https://sourcify.dev
// (choose "Elysium"), or use: npx hardhat verify --network elysium <address> <root> <seed> <guardian> <delay>
// if the Sourcify plugin is enabled.
const fs = require("fs");
const path = require("path");

const dir = path.join(__dirname, "..", "artifacts", "build-info");
const files = fs.readdirSync(dir).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
const info = files.find((b) => b.output.contracts["contracts/YEkosVault.sol"]?.YEkosVault);
if (!info) throw new Error("Compile first: npx hardhat compile");
const out = path.join(__dirname, "..", "verify");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "YEkosVault.input.json"), JSON.stringify(info.input, null, 1));
fs.writeFileSync(path.join(out, "README.txt"),
  `Compiler: v${info.solcLongVersion}\nContract: contracts/YEkosVault.sol:YEkosVault\n` +
  `Settings: optimizer ${info.input.settings.optimizer.enabled} (${info.input.settings.optimizer.runs} runs), evm ${info.input.settings.evmVersion}\n` +
  `Constructor arguments: bytes32 root, bytes32 seed, address guardian, uint64 delay\n`);
console.log(`verify/YEkosVault.input.json written (solc ${info.solcLongVersion})`);
