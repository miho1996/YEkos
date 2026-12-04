// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {YEkosVault} from "../YEkosVault.sol";

/// @dev Used only through eth_call (never deployed): runs a vault deployment, a signed queue
///      and a guardian cancel inside one simulated contract creation, and returns the results.
contract Preflight {
    constructor(bytes32 root, bytes32 seed, bytes memory data, uint256 leaf, bytes32[67] memory sig, bytes32[8] memory path) {
        uint256 g0 = gasleft();
        YEkosVault v = new YEkosVault(root, seed, address(this), 3600);
        uint256 deployGas = g0 - gasleft();
        uint256 g1 = gasleft();
        v.queue(1, data, leaf, sig, path);
        uint256 queueGas = g1 - gasleft();
        v.cancel(0);
        bool cancelled = v.pending(0).done;
        bytes memory ret = abi.encode(address(v), deployGas, queueGas, cancelled);
        assembly { return(add(ret, 32), mload(ret)) }
    }
}
