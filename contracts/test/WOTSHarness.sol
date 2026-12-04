// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {WOTS} from "../WOTS.sol";

/// @dev Test-only wrapper that exposes the library.
contract WOTSHarness {
    function verify(
        bytes32 root,
        bytes32 seed,
        uint256 leaf,
        bytes32 m,
        bytes32[67] calldata sig,
        bytes32[8] calldata path
    ) external pure returns (bool) {
        return WOTS.verify(root, seed, leaf, m, sig, path);
    }

    function digits(bytes32 m) external pure returns (uint8[67] memory) {
        return WOTS.digits(m);
    }
}
