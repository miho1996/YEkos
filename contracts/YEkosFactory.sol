// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {YEkosVault} from "./YEkosVault.sol";

/// @title YEkosFactory
/// @notice Deploys YEkos vaults at deterministic (CREATE2) addresses.
contract YEkosFactory {
    event VaultCreated(address indexed vault, bytes32 indexed root, address guardian, uint64 delay);

    function create(bytes32 root, bytes32 seed, address guardian, uint64 delay, bytes32 salt)
        external
        returns (YEkosVault vault)
    {
        vault = new YEkosVault{salt: _salt(root, salt)}(root, seed, guardian, delay);
        emit VaultCreated(address(vault), root, guardian, delay);
    }

    function predict(bytes32 root, bytes32 seed, address guardian, uint64 delay, bytes32 salt)
        external
        view
        returns (address)
    {
        bytes32 initHash = keccak256(
            abi.encodePacked(type(YEkosVault).creationCode, abi.encode(root, seed, guardian, delay))
        );
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(root, salt), initHash))))
        );
    }

    function _salt(bytes32 root, bytes32 salt) internal pure returns (bytes32) {
        return keccak256(abi.encode(root, salt));
    }
}
